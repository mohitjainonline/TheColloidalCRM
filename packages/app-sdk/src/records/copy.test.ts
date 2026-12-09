// Copying a workspace's records between engines (R9) and the move flow of the StoreManager: every value arrives the same
// (decimals, dates, times, JSON, nulls, bookkeeping), a non-empty target is refused, requests wait during the move, the
// workspace uses the new store after `switched`. Postgres needs DATABASE_OWNER_URL, MySQL MYSQL_TEST_URL; the Sheet always runs.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { StoreManager } from '../store/manager.js';
import type { StoreConfig, StoreResolver } from '../store/types.js';
import { testEngines } from '../testing/index.js';
import { contractSchema } from './contract.js';
import { copyRecords, storeFingerprint } from './copy.js';

const cleanup: (() => Promise<void>)[] = [];
after(async () => { for (const f of cleanup.reverse()) await f().catch(() => {}); });
const { engines, storeOptions } = testEngines(cleanup);
const manifest = { slug: 'rct', tablePrefix: 'rct_', engines: ['postgres' as const, 'mysql' as const, 'sheets' as const], events: { emits: ['item.created'], consumes: [] } };
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const by = (n: string) => engines.find((e) => e.name === n)!;

function managerFor(current: { cfg: StoreConfig }, target?: StoreConfig) {
  const resolver: StoreResolver = { resolve: async () => current.cfg, resolveMove: async () => target!, forget: () => {} };
  const m = new StoreManager({ manifest, schema: contractSchema, migrationsDir: '/nonexistent', resolver, ...storeOptions });
  cleanup.push(() => m.close());
  return m;
}
async function seed(m: StoreManager) {
  const s = await m.forTenant('T1');
  await s.records(async ({ rec, publish }) => {
    for (let i = 1; i <= 7; i++) await rec.insert('items', { id: id(i), sku: `S-${i}`, qty: i, price: `${i}.25`, active: i % 2 === 0, data: i === 3 ? { a: [1, 'x'], b: null } : null,
      created_at: new Date(Date.UTC(2026, 11, i, 9, 30, 0, 123)), note: i === 5 ? 'नोट ✓' : null, color: 'red', due: i === 2 ? '2026-12-31' : null });
    await rec.insert('jobs', { id: 'j1', status: 'pending', due_at: new Date(Date.UTC(2026, 0, 1)), tries: 2 });
    await publish('item.created', { id: id(1) });
  });
  await s.onceRecords('k1', async () => ({ v: 1 }));
}

for (const [from, to] of [['sheets', 'postgres'], ['postgres', 'mysql'], ['mysql', 'sheets']] as const) {
  const skip = by(from).skip || by(to).skip;
  test(`copy ${from} -> ${to}: every table and value arrives the same; a target with data is refused`, { skip }, async () => {
    const a = managerFor({ cfg: await by(from).config() });
    const b = managerFor({ cfg: await by(to).config() });
    await seed(a);
    const src = await a.forTenant('T1'), dst = await b.forTenant('T1');
    const report = await copyRecords(src, dst, contractSchema, { batch: 3 });
    assert.equal(report.rows, 7 + 1 + 1 + 1);                                // items, jobs, outbox, idempotency (processed_events: 0)
    assert.deepEqual(report.tables.map((t) => [t.table, t.rows]).sort(), [['idempotency', 1], ['items', 7], ['jobs', 1], ['outbox', 1], ['processed_events', 0]].sort());
    assert.deepEqual(await storeFingerprint(dst, contractSchema), await storeFingerprint(src, contractSchema));
    const five = await dst.records(({ rec }) => rec.get('items', id(5)));
    assert.deepEqual([five!.note, five!.price, (five!.created_at as Date).toISOString()], ['नोट ✓', '5.25', '2026-12-05T09:30:00.123Z']);
    assert.equal((await dst.records(({ rec }) => rec.get('items', id(2))))!.due, '2026-12-31');
    await assert.rejects(copyRecords(src, dst, contractSchema), { code: 'target_not_empty' });
    assert.equal(await dst.records(({ rec }) => rec.count('items')), 7);   // the refused copy changed nothing
  });
}

test('move: requests wait while the data is copied; after `switched` the workspace uses the new store; a failed move switches nothing', { skip: by('postgres').skip || by('mysql').skip }, async () => {
  const current = { cfg: await by('postgres').config() };
  const target = await by('mysql').config();
  const m = managerFor(current, target);
  await seed(m);
  m.startMove('T1', '11111111-1111-4111-8111-111111111111');
  await assert.rejects(m.forTenant('T1'), { status: 503, code: 'datastore_moving' });
  let st = m.moveStatus('11111111-1111-4111-8111-111111111111');
  for (let i = 0; i < 100 && st.state === 'running'; i++) { await new Promise((r) => setTimeout(r, 100)); st = m.moveStatus('11111111-1111-4111-8111-111111111111'); }
  assert.equal(st.state, 'done', JSON.stringify(st));
  await assert.rejects(m.forTenant('T1'), { code: 'datastore_moving' });   // still waiting for core to switch
  current.cfg = target; m.switched('T1');
  const s = await m.forTenant('T1');
  assert.equal(await s.records(({ rec }) => rec.count('items')), 7);
  await s.records(({ rec }) => rec.insert('jobs', { id: 'after-move', status: 'pending', due_at: new Date(), tries: 0 }));

  // into a target that has data: refused, the workspace stays on its store and works again
  const m2 = managerFor({ cfg: await by('postgres').config() }, target);
  await seed(m2);
  m2.startMove('T1', '22222222-2222-4222-8222-222222222222');
  let st2 = m2.moveStatus('22222222-2222-4222-8222-222222222222');
  for (let i = 0; i < 100 && st2.state === 'running'; i++) { await new Promise((r) => setTimeout(r, 100)); st2 = m2.moveStatus('22222222-2222-4222-8222-222222222222'); }
  assert.deepEqual([st2.state, (st2 as { error?: { code: string } }).error?.code], ['failed', 'target_not_empty']);
  assert.equal(await (await m2.forTenant('T1')).records(({ rec }) => rec.count('items')), 7);
});
