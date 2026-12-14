// Integration tests (P8): apps talking to each other through core. Two real SDK apps run on local ports:
//   demo-stock  (prefix dst_): levels + reservations; internal ops reserve / release / level; consumes order.cancelled
//   demo-orders (prefix dor_): orders placed with a persisted saga (reserve stock, else reject); emits order.cancelled
// Run with both apps in the SAME workspace database, and with each app in its OWN database.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { createPool, type Pool } from '@crm/db';
import { loadConfig } from '@crm/shared';
import {
  CoreClient, HttpError, OutboxPoller, SagaRunner, StoreManager, coreResolver, createAppServer, defineManifest, generateKeyPair,
  signToken, startSaga, uuidv7, type SagaDefinition, type Tx
} from '@crm/app-sdk';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../app.js';
import type { EventBus } from './bus.js';

const enabled = !!process.env.DATABASE_URL && !!process.env.DATABASE_ADMIN_URL && !!process.env.DATABASE_OWNER_URL;
const skip = enabled ? false : 'no database configured';
const run = Date.now().toString(36);
const PW = 'correct-horse-battery';
const ROLE = `p8_user_${run}`; const ROLE_PW = `p8-secret-${run}-pw`;
const hooks = { lookup: async () => ['127.0.0.1'], exemptHosts: ['db.test'], plaintextHosts: ['db.test'], rateLimit: 1000, descTtlMs: 0 };
const coreKeys = generateKeyPair(), stockKeys = generateKeyPair(), ordersKeys = generateKeyPair();
const b64 = (pem: string) => Buffer.from(pem).toString('base64');

let core: FastifyInstance; let stockApp: FastifyInstance; let ordersApp: FastifyInstance; let admin: Pool; let owner: Pool; let bus!: EventBus;
let stockStores: StoreManager; let ordersStores: StoreManager; let runner: SagaRunner; let stockPoller: OutboxPoller; let ordersPoller: OutboxPoller;
let coreUrl = '', stockUrl = '', ordersUrl = '', ownerUrl = '', migDir = ''; let dbPort = 0;
let stockDown = false;
const dbs: string[] = [];

let lastLevelCtx: { userId?: string; perms: string[] } | null = null;   // what demo-stock saw on its last "level" call
const STOCK_SQL = `CREATE TABLE dst_levels (sku text PRIMARY KEY, on_hand int NOT NULL, reserved int NOT NULL DEFAULT 0, CHECK (reserved >= 0 AND reserved <= on_hand));
CREATE TABLE dst_reservations (order_id text PRIMARY KEY, sku text NOT NULL, qty int NOT NULL, status text NOT NULL);`;
const ORDERS_SQL = `CREATE TABLE dor_orders (id text PRIMARY KEY, sku text NOT NULL, qty int NOT NULL, status text NOT NULL, reason text);`;

/** demo-stock: release a reservation (idempotent; leaves a tombstone so a late reserve for that order is refused). */
async function releaseIn(t: Tx, orderId: string): Promise<boolean> {
  const r = (await t.db.query<{ sku: string; qty: number; status: string }>(`SELECT sku, qty, status FROM ${t.table('reservations')} WHERE order_id = $1 FOR UPDATE`, [orderId]))[0];
  if (!r) { await t.db.execute(`INSERT INTO ${t.table('reservations')} (order_id, sku, qty, status) VALUES ($1, '', 0, 'released')`, [orderId]); return false; }
  if (r.status !== 'active') return false;
  await t.db.execute(`UPDATE ${t.table('levels')} SET reserved = reserved - $2 WHERE sku = $1`, [r.sku, r.qty]);
  await t.db.execute(`UPDATE ${t.table('reservations')} SET status = 'released' WHERE order_id = $1`, [orderId]);
  await t.publish('stock.released', { orderId, sku: r.sku, qty: r.qty });
  return true;
}

before(async () => {
  if (!enabled) return;
  const base = loadConfig();
  ownerUrl = base.DATABASE_OWNER_URL!; dbPort = Number(new URL(base.DATABASE_URL).port);
  admin = createPool(base.DATABASE_ADMIN_URL!, 4); owner = createPool(ownerUrl, 2);
  await owner.query(`CREATE ROLE ${ROLE} LOGIN PASSWORD '${ROLE_PW}'`);
  migDir = await mkdtemp(join(tmpdir(), 'p8-mig-'));
  for (const [app, sql] of [['stock', STOCK_SQL], ['orders', ORDERS_SQL]] as const) {
    await mkdir(join(migDir, app, 'postgres'), { recursive: true });
    await writeFile(join(migDir, app, 'postgres', '001_init.sql'), sql);
  }

  const config = { ...base, DEFAULT_APPS: '', DEV_APPS: 'demo-stock,demo-orders', CORE_SIGNING_KEY: coreKeys.privateKey,
    APP_PUBLIC_KEYS: `demo-stock=${b64(stockKeys.publicKey)},demo-orders=${b64(ordersKeys.publicKey)}` };
  const appFetch: typeof fetch = async (input, init) => {
    const u = String(input);
    if (u.startsWith('http://app-demo-stock:8080')) { if (stockDown) throw new TypeError('fetch failed'); return fetch(u.replace('http://app-demo-stock:8080', stockUrl), init); }
    return fetch(u.replace('http://app-demo-orders:8080', ordersUrl), init);
  };
  core = await buildApp({ config, pool: createPool(config.DATABASE_URL, 6), adminPool: admin, otpSender: { async send() {} }, dataStoreHooks: hooks, appFetch, exposeBus: (b) => { bus = b; } });
  await core.listen({ port: 0, host: '127.0.0.1' });
  coreUrl = `http://127.0.0.1:${(core.server.address() as AddressInfo).port}`;

  // ---------------------------------------------------------------- demo-stock
  const stockM = defineManifest({ slug: 'demo-stock', name: 'Demo stock', version: '0.1.0', priceMonthlyInr: 0, tablePrefix: 'dst_', engines: ['postgres'],
    provides: [{ name: 'reserve', scope: 'demo-stock:reserve', write: true }, { name: 'release', scope: 'demo-stock:release', write: true }, { name: 'level', scope: 'demo-stock:read' }],
    events: { emits: ['stock.reserved', 'stock.released'], consumes: ['order.cancelled'] } });
  const stockClient = new CoreClient({ coreUrl, appSlug: 'demo-stock', privateKey: stockKeys.privateKey });
  stockStores = new StoreManager({ manifest: stockM, resolver: coreResolver(stockClient, 0), migrationsDir: join(migDir, 'stock') });
  stockApp = await createAppServer({ manifest: stockM, corePublicKey: coreKeys.publicKey, stores: stockStores,
    routes: (app) => {
      app.post('/levels', async (req) => {
        const { sku, onHand } = req.body as { sku: string; onHand: number };
        await (await req.store()).tx(({ db, table }) => db.execute(`INSERT INTO ${table('levels')} (sku, on_hand) VALUES ($1, $2) ON CONFLICT (sku) DO UPDATE SET on_hand = EXCLUDED.on_hand`, [sku, onHand]));
        return { sku, onHand };
      });
    },
    api: {
      reserve: async (req) => {
        const { orderId, sku, qty } = req.body as { orderId: string; sku: string; qty: number };
        return (await req.store()).once(`reserve:${orderId}`, async (t) => {
          if ((await t.db.query(`SELECT 1 FROM ${t.table('reservations')} WHERE order_id = $1`, [orderId])).length) throw new HttpError(409, 'order_released', 'This order was already released');
          const lvl = (await t.db.query<{ on_hand: number; reserved: number }>(`SELECT on_hand, reserved FROM ${t.table('levels')} WHERE sku = $1 FOR UPDATE`, [sku]))[0];
          if (!lvl || lvl.on_hand - lvl.reserved < qty) throw new HttpError(409, 'insufficient_stock', `Only ${lvl ? lvl.on_hand - lvl.reserved : 0} available`);
          await t.db.execute(`UPDATE ${t.table('levels')} SET reserved = reserved + $2 WHERE sku = $1`, [sku, qty]);
          await t.db.execute(`INSERT INTO ${t.table('reservations')} (order_id, sku, qty, status) VALUES ($1, $2, $3, 'active')`, [orderId, sku, qty]);
          await t.publish('stock.reserved', { orderId, sku, qty });
          return { reserved: qty };
        });
      },
      release: async (req) => ({ released: await (await req.store()).tx((t) => releaseIn(t, (req.body as { orderId: string }).orderId)) }),
      level: async (req) => { lastLevelCtx = req.ctx; return (await (await req.store()).tx(({ db, table }) => db.query(`SELECT sku, on_hand, reserved FROM ${table('levels')} WHERE sku = $1`, [(req.body as { sku: string }).sku])))[0] ?? null }
    },
    events: { 'order.cancelled': async (t, e) => { await releaseIn(t, (e.payload as { orderId: string }).orderId); } } });
  await stockApp.listen({ port: 0, host: '127.0.0.1' });
  stockUrl = `http://127.0.0.1:${(stockApp.server.address() as AddressInfo).port}`;
  stockPoller = new OutboxPoller({ stores: stockStores, send: (ev) => stockClient.publishEvents(ev) });

  // ---------------------------------------------------------------- demo-orders
  const ordersM = defineManifest({ slug: 'demo-orders', name: 'Demo orders', version: '0.1.0', priceMonthlyInr: 0, tablePrefix: 'dor_', engines: ['postgres'], dependsOn: ['demo-stock'],
    permissions: ['demo-stock:reserve', 'demo-stock:release', 'demo-stock:read'], events: { emits: ['order.cancelled'], consumes: ['stock.reserved'] } });
  const ordersClient = new CoreClient({ coreUrl, appSlug: 'demo-orders', privateKey: ordersKeys.privateKey });
  ordersStores = new StoreManager({ manifest: ordersM, resolver: coreResolver(ordersClient, 0), migrationsDir: join(migDir, 'orders') });
  type Place = { sku: string; qty: number };
  const placeOrder: SagaDefinition<Place> = {
    type: 'place-order',
    steps: [{
      name: 'reserve',
      run: (ctx) => ordersClient.call('demo-stock', '/reserve', { tenantId: ctx.tenantId, method: 'POST', body: { orderId: ctx.sagaId, sku: ctx.data.sku, qty: ctx.data.qty } }),
      compensate: async (ctx) => { await ordersClient.call('demo-stock', '/release', { tenantId: ctx.tenantId, method: 'POST', body: { orderId: ctx.sagaId } }); }
    }],
    onDone: async (t, ctx) => { await t.db.execute(`UPDATE ${t.table('orders')} SET status = 'confirmed' WHERE id = $1`, [ctx.sagaId]); },
    onFailed: async (t, ctx, reason) => { await t.db.execute(`UPDATE ${t.table('orders')} SET status = 'rejected', reason = $2 WHERE id = $1`, [ctx.sagaId, reason]); }
  };
  runner = new SagaRunner({ stores: ordersStores, sagas: [placeOrder], maxAttempts: 2, backoffMs: () => 0 });
  const getOrder = async (s: Awaited<ReturnType<StoreManager['forTenant']>>, id: string) =>
    (await s.tx(({ db, table }) => db.query<{ id: string; status: string; reason: string | null }>(`SELECT id, status, reason FROM ${table('orders')} WHERE id = $1`, [id])))[0];
  ordersApp = await createAppServer({ manifest: ordersM, corePublicKey: coreKeys.publicKey, stores: ordersStores, routes: (app) => {
    app.post('/orders', async (req, reply) => {
      const { sku, qty } = req.body as Place;
      const s = await req.store(); const id = uuidv7();
      await s.tx(async (t) => {
        await t.db.execute(`INSERT INTO ${t.table('orders')} (id, sku, qty, status) VALUES ($1, $2, $3, 'pending_stock')`, [id, sku, qty]);
        await startSaga(t, 'place-order', id, { sku, qty });
      });
      await runner.run(s, id);
      const o = await getOrder(s, id);
      return reply.code(o!.status === 'confirmed' ? 201 : o!.status === 'rejected' ? 409 : 202).send(o);
    });
    app.get('/orders/:id', async (req) => getOrder(await req.store(), (req.params as { id: string }).id));
    app.post('/orders/:id/cancel', async (req) => {
      const id = (req.params as { id: string }).id;
      await (await req.store()).tx(async (t) => {
        if (await t.db.execute(`UPDATE ${t.table('orders')} SET status = 'cancelled' WHERE id = $1 AND status = 'confirmed'`, [id])) await t.publish('order.cancelled', { orderId: id });
      });
      return { id, status: 'cancelled' };
    });
  } });
  await ordersApp.listen({ port: 0, host: '127.0.0.1' });
  ordersUrl = `http://127.0.0.1:${(ordersApp.server.address() as AddressInfo).port}`;
  ordersPoller = new OutboxPoller({ stores: ordersStores, send: (ev) => ordersClient.publishEvents(ev) });
});
after(async () => {
  for (const a of [ordersApp, stockApp]) if (a) await a.close();
  for (const s of [ordersStores, stockStores]) if (s) await s.close();
  if (core) await core.close();
  if (owner) { for (const db of dbs) await owner.query(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`).catch(() => {}); await owner.query(`DROP OWNED BY ${ROLE}`).catch(() => {}); await owner.query(`DROP ROLE IF EXISTS ${ROLE}`).catch(() => {}); await owner.end(); }
  if (admin) await admin.end();
  if (migDir) await rm(migDir, { recursive: true, force: true });
});

type Auth = { accessToken: string; tenantId: string };
const call = (method: 'GET' | 'POST', url: string, tok: string, payload?: unknown) => core.inject({ method, url, payload: payload as object, headers: { authorization: `Bearer ${tok}` } });
async function signup(name: string): Promise<Auth> {
  const r = await core.inject({ method: 'POST', url: '/v1/auth/signup', payload: { email: `${name}-${run}@t.example`, password: PW, fullName: name, businessName: `${name} Co ${run}` } });
  assert.equal(r.statusCode, 201, r.body);
  return r.json();
}
async function newDb(tag: string) { const db = `p8_${tag}_${run}`; await owner.query(`CREATE DATABASE ${db} OWNER ${ROLE}`); dbs.push(db); return db; }
const storeBody = (database: string) => ({ engine: 'postgres', host: 'db.test', port: dbPort, database, user: ROLE, password: ROLE_PW, tlsMode: 'verify' });
async function q(db: string, sql: string) {
  const u = new URL(ownerUrl); u.pathname = `/${db}`;
  const c = new pg.Client({ connectionString: u.toString() }); await c.connect();
  try { return (await c.query(sql)).rows; } finally { await c.end(); }
}
/** A workspace with both apps; layout 'same' = both in the workspace database, 'separate' = each app in its own database. */
async function workspace(name: string, layout: 'same' | 'separate', seed = true) {
  const t = await signup(name);
  const out: { t: Auth; stockDb: string; ordersDb: string } = { t, stockDb: '', ordersDb: '' };
  if (layout === 'same') {
    const ws = await newDb(`${name}_ws`);
    assert.equal((await call('POST', '/v1/data-store', t.accessToken, storeBody(ws))).statusCode, 201);
    out.stockDb = out.ordersDb = ws;
  } else {
    out.stockDb = await newDb(`${name}_stock`); out.ordersDb = await newDb(`${name}_orders`);
    assert.equal((await call('POST', '/v1/data-stores/apps/demo-stock', t.accessToken, storeBody(out.stockDb))).statusCode, 201);
    assert.equal((await call('POST', '/v1/data-stores/apps/demo-orders', t.accessToken, storeBody(out.ordersDb))).statusCode, 201);
  }
  assert.deepEqual((await call('POST', '/v1/marketplace/apps/demo-orders/subscribe', t.accessToken, { withDependencies: true })).json().added, ['demo-stock', 'demo-orders']);
  if (seed) assert.equal((await call('POST', '/v1/apps/demo-stock/levels', t.accessToken, { sku: 'W', onHand: 10 })).statusCode, 200);
  return out;
}
const reserved = async (db: string) => (await q(db, `SELECT reserved FROM dst_levels WHERE sku='W'`))[0].reserved as number;
/** Drain both outboxes into core's bus, then deliver everything that is due. */
async function pump() { await stockPoller.runOnce(); await ordersPoller.runOnce(); await bus.deliverDue(); }

for (const layout of ['same', 'separate'] as const) {
  test(`SAGA (${layout} database): stock is reserved or the order is rejected; cancelling releases the stock through an event`, { skip }, async () => {
    const w = await workspace(`s${layout}`, layout);
    const ok = await call('POST', '/v1/apps/demo-orders/orders', w.t.accessToken, { sku: 'W', qty: 3 });
    assert.deepEqual([ok.statusCode, ok.json().status], [201, 'confirmed']);
    assert.equal(await reserved(w.stockDb), 3);

    const no = await call('POST', '/v1/apps/demo-orders/orders', w.t.accessToken, { sku: 'W', qty: 50 });
    assert.deepEqual([no.statusCode, no.json().status], [409, 'rejected']);
    assert.match(no.json().reason, /Only 7 available/);
    assert.equal(await reserved(w.stockDb), 3);   // nothing to undo: the reservation was refused

    // where the tables live
    const tables = async (db: string) => (await q(db, `SELECT table_name FROM information_schema.tables WHERE table_name IN ('dst_levels','dor_orders') ORDER BY 1`)).map((r) => r.table_name);
    if (layout === 'same') assert.deepEqual(await tables(w.stockDb), ['dor_orders', 'dst_levels']);
    else { assert.deepEqual(await tables(w.stockDb), ['dst_levels']); assert.deepEqual(await tables(w.ordersDb), ['dor_orders']); }

    // cancel -> order.cancelled (orders outbox) -> core bus -> demo-stock /_events -> release
    assert.equal((await call('POST', `/v1/apps/demo-orders/orders/${ok.json().id}/cancel`, w.t.accessToken, {})).statusCode, 200);
    await pump();
    assert.equal(await reserved(w.stockDb), 0);
    const dl = (await admin.query(`SELECT e.event_type, d.target_app, d.status FROM app_event_deliveries d JOIN app_events e USING (event_id) WHERE d.tenant_id=$1 ORDER BY 1, 2`, [w.t.tenantId])).rows;
    assert.ok(dl.some((r) => r.event_type === 'order.cancelled' && r.target_app === 'demo-stock' && r.status === 'delivered'), JSON.stringify(dl));
    assert.ok(dl.some((r) => r.event_type === 'stock.reserved' && r.target_app === 'demo-orders' && r.status === 'delivered'));
    // delivered again (at-least-once): applied once
    await admin.query(`UPDATE app_event_deliveries SET status='pending', next_attempt_at=now() WHERE tenant_id=$1`, [w.t.tenantId]);
    await admin.query(`UPDATE app_events SET payload='{"orderId":"${ok.json().id}"}' WHERE tenant_id=$1 AND event_type='order.cancelled'`, [w.t.tenantId]);
    await bus.deliverDue();
    assert.equal(await reserved(w.stockDb), 0);
    assert.equal((await admin.query(`SELECT count(*)::int n FROM app_events WHERE tenant_id=$1 AND payload IS NOT NULL`, [w.t.tenantId])).rows[0].n, 0);   // payloads dropped once delivered
  });
}

test('SAGA RETRY: stock app down -> order stays pending and is retried; back up -> confirmed', { skip }, async () => {
  const w = await workspace('sr', 'separate');
  stockDown = true;
  const p = await call('POST', '/v1/apps/demo-orders/orders', w.t.accessToken, { sku: 'W', qty: 2 });
  stockDown = false;
  assert.deepEqual([p.statusCode, p.json().status], [202, 'pending_stock']);
  await runner.runOnce();
  assert.equal((await call('GET', `/v1/apps/demo-orders/orders/${p.json().id}`, w.t.accessToken)).json().status, 'confirmed');
  assert.equal(await reserved(w.stockDb), 2);
});

test('SAGA GIVE UP: still down after the retries -> compensate (release, idempotent) -> order rejected; a late reserve is refused', { skip }, async () => {
  const w = await workspace('sg', 'separate');
  stockDown = true;
  const p = await call('POST', '/v1/apps/demo-orders/orders', w.t.accessToken, { sku: 'W', qty: 2 });   // attempt 1 fails
  assert.equal(p.json().status, 'pending_stock');
  await runner.runOnce();                                                                              // attempt 2 fails -> compensating; release fails too
  assert.equal((await q(w.ordersDb, `SELECT status FROM dor_sagas WHERE id='${p.json().id}'`))[0].status, 'compensating');
  stockDown = false;
  await runner.runOnce();                                                                              // release works -> failed -> rejected
  const o = (await call('GET', `/v1/apps/demo-orders/orders/${p.json().id}`, w.t.accessToken)).json();
  assert.equal(o.status, 'rejected');
  assert.equal(await reserved(w.stockDb), 0);
  assert.deepEqual((await q(w.stockDb, `SELECT status FROM dst_reservations WHERE order_id='${p.json().id}'`))[0], { status: 'released' });
  const late = await fetch(`${coreUrl}/internal/apps/demo-stock/reserve`, { method: 'POST', headers: { 'content-type': 'application/json',
    authorization: `Bearer ${signToken(ordersKeys.privateKey, { iss: 'app:demo-orders', sub: 'app:demo-orders', aud: 'core', tid: w.t.tenantId })}` }, body: JSON.stringify({ orderId: p.json().id, sku: 'W', qty: 2 }) });
  assert.equal(late.status, 409);
  assert.equal(await reserved(w.stockDb), 0);
});

test('INTERNAL CALLS: only declared scopes, only apps the workspace has, read-only blocks writes, users cannot reach /_api', { skip }, async () => {
  const w = await workspace('ic', 'separate');
  const as = (key: string, slug: string, tid = w.t.tenantId) => signToken(key, { iss: `app:${slug}`, sub: `app:${slug}`, aud: 'core', tid });
  const post = (path: string, token: string, body: unknown = {}) => fetch(`${coreUrl}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
  const lvl = await post('/internal/apps/demo-stock/level', as(ordersKeys.privateKey, 'demo-orders'), { sku: 'W' });
  assert.deepEqual([lvl.status, ((await lvl.json()) as { on_hand: number }).on_hand], [200, 10]);
  assert.equal((await post('/internal/apps/demo-orders/anything', as(stockKeys.privateKey, 'demo-stock'))).status, 404);         // provides nothing
  assert.equal((await post('/internal/apps/demo-stock/nope', as(ordersKeys.privateKey, 'demo-orders'))).status, 404);
  // made for a person (N2 step 1): core reads that person's permissions in this business and passes them on;
  // without a person, no permissions; someone not active in the business is refused
  const ownerId = (await admin.query(`SELECT user_id FROM memberships WHERE tenant_id=$1`, [w.t.tenantId])).rows[0].user_id as string;
  const asUser = (uid: string) => signToken(ordersKeys.privateKey, { iss: 'app:demo-orders', sub: 'app:demo-orders', aud: 'core', tid: w.t.tenantId, uid });
  assert.equal((await post('/internal/apps/demo-stock/level', asUser(ownerId), { sku: 'W' })).status, 200);
  assert.deepEqual([lastLevelCtx?.userId, lastLevelCtx?.perms], [ownerId, ['*']]);
  assert.equal((await post('/internal/apps/demo-stock/level', as(ordersKeys.privateKey, 'demo-orders'), { sku: 'W' })).status, 200);
  assert.deepEqual(lastLevelCtx?.perms, []);
  const stranger = await post('/internal/apps/demo-stock/level', asUser((await signup('ic-x')).tenantId && (await admin.query(`SELECT id FROM users WHERE email=$1`, [`ic-x-${run}@t.example`])).rows[0].id), { sku: 'W' });
  assert.deepEqual([stranger.status, ((await stranger.json()) as { error: { code: string } }).error.code], [403, 'user_inactive']);
  const scope = await post('/internal/apps/demo-stock/reserve', as(stockKeys.privateKey, 'demo-stock'), { orderId: 'x', sku: 'W', qty: 1 });
  assert.deepEqual([scope.status, ((await scope.json()) as { error: { code: string } }).error.code], [403, 'forbidden_scope']);
  assert.equal((await post('/internal/apps/demo-stock/level', as(ordersKeys.privateKey, 'demo-orders', (await signup('ic2')).tenantId), { sku: 'W' })).status, 403);   // workspace without the apps

  const r = await workspace('ic3', 'separate', false);   // no request after subscribing, so the gate reads the change below fresh
  await admin.query(`UPDATE app_subscriptions SET status='read_only' WHERE tenant_id=$1 AND app_slug='demo-stock'`, [r.t.tenantId]);
  const ro = await post('/internal/apps/demo-stock/reserve', as(ordersKeys.privateKey, 'demo-orders', r.t.tenantId), { orderId: 'y', sku: 'W', qty: 1 });
  assert.deepEqual([ro.status, ((await ro.json()) as { error: { code: string } }).error.code], [403, 'app_read_only']);
  assert.equal((await post('/internal/apps/demo-stock/level', as(ordersKeys.privateKey, 'demo-orders', r.t.tenantId), { sku: 'W' })).status, 200);   // reads still work

  assert.equal((await call('POST', '/v1/apps/demo-stock/_api/level', w.t.accessToken, { sku: 'W' })).statusCode, 404);
});

test('EVENTS IN: an app publishes only its own declared events, for its workspace; publishing twice is a no-op', { skip }, async () => {
  const w = await workspace('ev', 'separate');
  const pub = (token: string, body: unknown) => fetch(`${coreUrl}/internal/events`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
  const tok = signToken(ordersKeys.privateKey, { iss: 'app:demo-orders', sub: 'app:demo-orders', aud: 'core', tid: w.t.tenantId });
  const ev = (o: Partial<{ type: string; tenantId: string; eventId: string }> = {}) => ({ eventId: o.eventId ?? uuidv7(), tenantId: o.tenantId ?? w.t.tenantId, type: o.type ?? 'order.cancelled', payload: { orderId: 'none' } });
  assert.equal((await pub(tok, { source: 'demo-stock', events: [ev()] })).status, 403);
  assert.equal((await pub(tok, { source: 'demo-orders', events: [ev({ type: 'stock.reserved' })] })).status, 422);
  assert.equal((await pub(tok, { source: 'demo-orders', events: [ev({ tenantId: (await signup('ev2')).tenantId })] })).status, 403);
  const one = ev();
  assert.deepEqual(await (await pub(tok, { source: 'demo-orders', events: [one] })).json(), { accepted: 1 });
  assert.deepEqual(await (await pub(tok, { source: 'demo-orders', events: [one] })).json(), { accepted: 0 });
  assert.equal((await admin.query(`SELECT count(*)::int n FROM app_event_deliveries WHERE event_id=$1`, [one.eventId])).rows[0].n, 1);   // fanned out to demo-stock once
});

test('DELIVERY: a down app is retried with backoff; an app the workspace no longer has is skipped', { skip }, async () => {
  const w = await workspace('dl', 'separate');
  const tok = signToken(ordersKeys.privateKey, { iss: 'app:demo-orders', sub: 'app:demo-orders', aud: 'core', tid: w.t.tenantId });
  const publish = async () => { const id = uuidv7(); await fetch(`${coreUrl}/internal/events`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${tok}` },
    body: JSON.stringify({ source: 'demo-orders', events: [{ eventId: id, tenantId: w.t.tenantId, type: 'order.cancelled', payload: { orderId: 'none' } }] }) }); return id; };
  const a = await publish();
  stockDown = true;
  await bus.deliverDue();
  stockDown = false;
  const d = (await admin.query(`SELECT status, attempts, last_error, next_attempt_at > now() AS later FROM app_event_deliveries WHERE event_id=$1`, [a])).rows[0];
  assert.deepEqual([d.status, d.attempts, d.last_error, d.later], ['pending', 1, 'app_unavailable', true]);

  const b = await publish();
  assert.equal((await call('POST', '/v1/marketplace/apps/demo-orders/cancel', w.t.accessToken, {})).json().cancelled, true);
  assert.equal((await call('POST', '/v1/marketplace/apps/demo-stock/cancel', w.t.accessToken, {})).json().cancelled, true);
  await bus.deliverDue();
  assert.equal((await admin.query(`SELECT status FROM app_event_deliveries WHERE event_id=$1`, [b])).rows[0].status, 'skipped');
});
