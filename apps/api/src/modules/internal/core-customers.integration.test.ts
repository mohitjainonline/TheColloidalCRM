// Integration tests (P11): customers stay in core as shared master data; apps in their own containers use them through
// /internal/core/customers (SDK: client.customers) and hear about changes as customer.* events on the bus.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPool, type Pool } from '@crm/db';
import { loadConfig } from '@crm/shared';
import { CoreClient, HttpError, StoreManager, coreResolver, createAppServer, defineManifest, generateKeyPair } from '@crm/app-sdk';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../app.js';
import { bridgeLegacyEvent, type EventBus } from '../bus/bus.js';

const enabled = !!process.env.DATABASE_URL && !!process.env.DATABASE_ADMIN_URL && !!process.env.DATABASE_OWNER_URL;
const skip = enabled ? false : 'no database configured';
const run = Date.now().toString(36);
const PW = 'correct-horse-battery';
const coreKeys = generateKeyPair(), ordersKeys = generateKeyPair(), stockKeys = generateKeyPair();
const b64 = (pem: string) => Buffer.from(pem).toString('base64');

let core: FastifyInstance; let ordersApp: FastifyInstance; let admin: Pool; let owner: Pool; let bus!: EventBus; let stores: StoreManager;
let orders: CoreClient; let stock: CoreClient; let ordersUrl = ''; let migDir = '';
const heard: { type: string; payload: { customerId: string; businessName: string } }[] = [];
const tenants: string[] = [];

before(async () => {
  if (!enabled) return;
  const base = loadConfig();
  admin = createPool(base.DATABASE_ADMIN_URL!, 4); owner = createPool(base.DATABASE_OWNER_URL!, 2);
  const config = { ...base, DEV_APPS: 'demo-stock,demo-orders', CORE_SIGNING_KEY: coreKeys.privateKey,
    APP_PUBLIC_KEYS: `demo-orders=${b64(ordersKeys.publicKey)},demo-stock=${b64(stockKeys.publicKey)}`,
    HOSTED_DB_ENABLED: true, HOSTED_DB_HOST: '127.0.0.1', HOSTED_DB_PORT: Number(new URL(base.DATABASE_URL).port) };
  const appFetch: typeof fetch = (input, init) => fetch(String(input).replace('http://app-demo-orders:8080', ordersUrl), init);
  core = await buildApp({ config, pool: createPool(config.DATABASE_URL, 6), adminPool: admin, otpSender: { async send() {} }, appFetch, exposeBus: (b) => { bus = b; } });
  await core.listen({ port: 0, host: '127.0.0.1' });
  const coreUrl = `http://127.0.0.1:${(core.server.address() as AddressInfo).port}`;
  orders = new CoreClient({ coreUrl, appSlug: 'demo-orders', privateKey: ordersKeys.privateKey });
  stock = new CoreClient({ coreUrl, appSlug: 'demo-stock', privateKey: stockKeys.privateKey });

  // a demo-orders container that listens to customer events (its dedupe table lives in its hosted database)
  migDir = await mkdtemp(join(tmpdir(), 'p11-'));
  const manifest = defineManifest({ slug: 'demo-orders', name: 'Demo orders', version: '0.1.0', priceMonthlyInr: 0, tablePrefix: 'dor_', engines: ['postgres'],
    events: { consumes: ['customer.created', 'customer.updated'] } });
  stores = new StoreManager({ manifest, resolver: coreResolver(orders, 0), migrationsDir: migDir });
  ordersApp = await createAppServer({ manifest, corePublicKey: coreKeys.publicKey, stores, routes: () => {},
    events: { 'customer.created': async (_t, e) => { heard.push(e as never); }, 'customer.updated': async (_t, e) => { heard.push(e as never); } } });
  await ordersApp.listen({ port: 0, host: '127.0.0.1' });
  ordersUrl = `http://127.0.0.1:${(ordersApp.server.address() as AddressInfo).port}`;
});
after(async () => {
  if (ordersApp) await ordersApp.close();
  if (stores) await stores.close();
  if (core) await core.close();
  if (owner) { for (const t of tenants) { const n = `ws_${t.replace(/-/g, '')}`; await owner.query(`DROP DATABASE IF EXISTS ${n} WITH (FORCE)`).catch(() => {}); await owner.query(`DROP ROLE IF EXISTS ${n}_rt`).catch(() => {}); await owner.query(`DROP ROLE IF EXISTS ${n}`).catch(() => {}); } await owner.end(); }
  if (admin) await admin.end();
  if (migDir) await rm(migDir, { recursive: true, force: true });
});

type Auth = { accessToken: string; tenantId: string };
const call = (method: 'GET' | 'POST' | 'PATCH', url: string, tok: string, payload?: unknown) => core.inject({ method, url, payload: payload as object, headers: { authorization: `Bearer ${tok}` } });
async function workspace(name: string): Promise<Auth> {   // DEFAULT_APPS=all in tests: Customers is on; add the demo apps
  const r = await core.inject({ method: 'POST', url: '/v1/auth/signup', payload: { email: `${name}-${run}@t.example`, password: PW, fullName: name, businessName: `${name} Co ${run}` } });
  assert.equal(r.statusCode, 201, r.body);
  const t = r.json() as Auth; tenants.push(t.tenantId);
  assert.equal((await call('POST', '/v1/marketplace/apps/demo-orders/subscribe', t.accessToken, { withDependencies: true })).statusCode, 200);
  return t;
}
const code = async (p: Promise<unknown>) => { try { await p; return 'ok'; } catch (e) { return (e as HttpError).code; } };

test('CORE CUSTOMERS API: an app lists, reads, creates and updates customers of its workspace, with the same rules, audit and events', { skip }, async () => {
  const t = await workspace('cc1');
  const made = await orders.customers.create(t.tenantId, { businessName: 'Sharma Traders', whatsappNumber: '+919800000123', creditLimit: 50000 });
  assert.equal(made.business_name, 'Sharma Traders');
  assert.match(made.code, /^CUS-/);
  assert.equal((await orders.customers.get(t.tenantId, made.id)).id, made.id);
  assert.deepEqual((await orders.customers.list(t.tenantId, { q: 'sharma' })).map((c) => c.id), [made.id]);
  assert.deepEqual((await orders.customers.list(t.tenantId, { whatsapp: '+919800000123' })).map((c) => c.id), [made.id]);
  assert.deepEqual((await orders.customers.list(t.tenantId, { ids: [made.id] })).map((c) => c.id), [made.id]);
  assert.equal((await orders.customers.update(t.tenantId, made.id, { creditLimit: 75000 })).credit_limit, '75000.00');
  // the user API sees the same customer: one source of truth
  assert.equal((await call('GET', `/v1/customers/${made.id}`, t.accessToken)).json().credit_limit, '75000.00');

  const audit = (await admin.query(`SELECT action, actor_type, after_data->>'app' AS app FROM audit_log WHERE tenant_id=$1 AND entity_id=$2 ORDER BY created_at`, [t.tenantId, made.id])).rows;
  assert.deepEqual(audit.map((a) => [a.action, a.actor_type, a.app]), [['customer.create', 'system', 'demo-orders'], ['customer.update', 'system', 'demo-orders']]);
  const events = (await admin.query(`SELECT event_type FROM outbox_events WHERE tenant_id=$1 AND entity_id=$2 ORDER BY created_at`, [t.tenantId, made.id])).rows.map((r) => r.event_type);
  assert.deepEqual(events, ['customer.created', 'customer.updated']);
  assert.equal(await code(orders.customers.create(t.tenantId, { businessName: '' })), 'validation_error');
});

test('CORE CUSTOMERS RULES: only apps with the scope, only workspaces with the Customers app, writes refused while read-only, no cross-workspace reads', { skip }, async () => {
  const t = await workspace('cc2');
  const mine = await orders.customers.create(t.tenantId, { businessName: 'Mine' });
  assert.equal(await code(stock.customers.list(t.tenantId)), 'forbidden_scope');            // demo-stock has no customers scope
  const other = await workspace('cc3');
  assert.equal(await code(orders.customers.get(other.tenantId, mine.id)), 'not_found');     // another workspace's customer

  // status changes made before the first request of a fresh workspace, so the gate's 10 s cache reads them
  const ro = await workspace('cc3b');
  await admin.query(`UPDATE app_subscriptions SET status='read_only' WHERE tenant_id=$1 AND app_slug='customers'`, [ro.tenantId]);
  assert.equal(await code(orders.customers.list(ro.tenantId)), 'ok');
  assert.equal(await code(orders.customers.create(ro.tenantId, { businessName: 'No' })), 'app_read_only');
  const gone = await workspace('cc3c');
  await admin.query(`UPDATE app_subscriptions SET status='cancelled' WHERE tenant_id=$1 AND app_slug='customers'`, [gone.tenantId]);
  assert.equal(await code(orders.customers.list(gone.tenantId)), 'app_not_subscribed');
});

test('CUSTOMER EVENTS: a customer created by a person reaches the app that consumes customer.created', { skip }, async () => {
  const t = await workspace('cc4');
  const c = (await call('POST', '/v1/customers', t.accessToken, { businessName: 'Event Traders' })).json();
  const e = (await admin.query(`SELECT id, tenant_id, event_type, entity_id, payload FROM outbox_events WHERE tenant_id=$1 AND entity_id=$2`, [t.tenantId, c.id])).rows[0];
  // what the worker does for every legacy outbox event
  await bridgeLegacyEvent(bus, { eventId: e.id, tenantId: e.tenant_id, eventType: e.event_type, entityId: e.entity_id, payload: e.payload });
  await bus.deliverDue();
  const got = heard.find((h) => h.payload.customerId === c.id);
  assert.deepEqual([got?.type, got?.payload.businessName], ['customer.created', 'Event Traders']);
});
