// Integration tests: apps marketplace. A new workspace is EMPTY (no apps, not even Customers); apps are subscribed per
// workspace with their dependencies, enforced on the server, and cancelling keeps the data.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { createPool, type Pool } from '@crm/db';
import { loadConfig } from '@crm/shared';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../app.js';
import { hashPassword } from '../identity/password.js';
import { coreWithInventory, type CoreWithInventory } from '../../test-support/core-with-inventory.js';

const enabled = !!process.env.DATABASE_URL && !!process.env.DATABASE_ADMIN_URL;
const skip = enabled ? false : 'no database configured';
const run = Date.now().toString(36);
const PW = 'correct-horse-battery';

let app: FastifyInstance; let admin: Pool;
const sent: string[] = [];
const sender = { async sendText(a: { body: string }) { sent.push(a.body); return { messageId: `wamid.P${sent.length}${run}` }; } };
let h: CoreWithInventory;   // the real apps next to core (WhatsApp inbound goes through its app)
before(async () => {
  if (!enabled) return;
  // the REAL product default: DEFAULT_APPS is empty (the test script sets it to 'all' for the other suites)
  h = await coreWithInventory({ config: { DEFAULT_APPS: '', DEV_APPS: '' }, whatsapp: { sender }, ai: { aiFetch: (async () => new Response('{}', { status: 500 })) as unknown as typeof fetch } });
  app = h.core; admin = h.admin;
});
after(async () => { if (h) await h.close(); });

type Auth = { accessToken: string; tenantId: string };
type AppRow = { slug: string; installed: boolean; status: string | null; access: string | null; missingDependencies: string[]; trialEndsAt: string | null; needsSetup: boolean; connected: number };
const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, tok: string, payload?: unknown, headers: Record<string, string> = {}) =>
  app.inject({ method, url, payload: payload as object, headers: { authorization: `Bearer ${tok}`, ...headers } });
async function newTenant(name: string): Promise<Auth> {
  const r = await app.inject({ method: 'POST', url: '/v1/auth/signup', payload: { email: `${name}-${run}@t.example`, password: PW, fullName: name, businessName: `${name} Co ${run}` } });
  assert.equal(r.statusCode, 201, r.body);
  return r.json();
}
async function salesperson(tenantId: string, name: string) {
  const email = `${name}-${run}@t.example`;
  const u = (await admin.query('INSERT INTO users (email, password_hash, full_name) VALUES ($1,$2,$3) RETURNING id', [email, await hashPassword(PW), name])).rows[0];
  await admin.query(`INSERT INTO memberships (tenant_id, user_id, role_id) VALUES ($1,$2,(SELECT id FROM roles WHERE tenant_id=$1 AND name='salesperson'))`, [tenantId, u.id]);
  return (await app.inject({ method: 'POST', url: '/v1/auth/login', payload: { email, password: PW } })).json().accessToken as string;
}
const subscribe = (t: Auth, slug: string, withDependencies?: boolean) => call('POST', `/v1/marketplace/apps/${slug}/subscribe`, t.accessToken, withDependencies === undefined ? {} : { withDependencies });
const cancel = (t: Auth, slug: string) => call('POST', `/v1/marketplace/apps/${slug}/cancel`, t.accessToken, {});
const apps = async (t: Auth) => (await call('GET', '/v1/marketplace/apps', t.accessToken)).json().data as AppRow[];
const mirror = async (t: Auth) => (await admin.query(`SELECT settings->'plugins' AS p FROM tenants WHERE id=$1`, [t.tenantId])).rows[0].p as string[];

test('NEW WORKSPACE IS EMPTY: no apps at all, and every app route (Customers included) is refused on the server', { skip }, async () => {
  const t = await newTenant('mk1');
  const w = (await call('GET', '/v1/workspace', t.accessToken)).json();
  assert.deepEqual([w.apps, w.profileComplete, w.dataStore.connected], [[], false, false]);
  const list = await apps(t);
  assert.deepEqual(list.map((a) => a.slug), ['customers', 'products', 'inventory', 'payments', 'whatsapp', 'ai', 'email', 'leads', 'helpdesk', 'workflow', 'fieldsales', 'accounts', 'marketing', 'webhooks']);
  assert.ok(list.every((a) => !a.installed && a.status === null));
  assert.deepEqual(list.find((a) => a.slug === 'inventory')!.missingDependencies, ['customers', 'products']);
  assert.equal((await admin.query('SELECT count(*)::int n FROM app_subscriptions WHERE tenant_id=$1', [t.tenantId])).rows[0].n, 0);

  const id = randomUUID();
  const refused: [string, string, unknown?][] = [
    ['GET', '/v1/customers'], ['POST', '/v1/customers', { businessName: 'X' }], ['GET', '/v1/customer-groups'], ['GET', '/v1/products'], ['GET', '/v1/price-lists'],
    ['GET', `/v1/customers/${id}/price`], ['GET', '/v1/apps/ai/status'],
    ['POST', `/v1/apps/ai/customers/${id}/summary`, {}], ['GET', '/v1/apps/whatsapp/conversations'], ['GET', '/v1/whatsapp/accounts'], ['GET', '/v1/apps/webhooks/endpoints'],
    ['GET', '/v1/apps/payments/requests'], ['GET', '/v1/apps/inventory/orders']
  ];
  for (const [m, url, body] of refused) {
    const r = await call(m as 'GET' | 'POST', url, t.accessToken, body);
    assert.deepEqual([r.statusCode, r.json().error.code], [403, 'app_not_subscribed'], `${m} ${url}`);
  }
  const conn = await call('POST', '/v1/connections', t.accessToken, { kind: 'ai', provider: 'openai', secrets: { apiKey: 'sk-test-1234567890' }, config: { model: 'm' } });
  assert.deepEqual([conn.statusCode, conn.json().error.code], [403, 'app_not_subscribed']);
  // core stays free
  for (const url of ['/v1/workspace', '/v1/business-profile', '/v1/me', '/v1/marketplace/apps', '/v1/data-store']) assert.equal((await call('GET', url, t.accessToken)).statusCode, 200, url);
  // unauthenticated callers still get 401, not an app error
  assert.equal((await app.inject({ method: 'GET', url: '/v1/customers' })).statusCode, 401);
});

test('DEPENDENCIES: an app needs its dependencies first; they can come along in one step; a used app cannot be cancelled', { skip }, async () => {
  const t = await newTenant('mk2');
  const no = await subscribe(t, 'inventory');
  assert.deepEqual([no.statusCode, no.json().error.code], [409, 'app_dependency_missing']);
  assert.match(no.json().error.message, /Inventory needs Customers and Products/);
  assert.equal((await subscribe(t, 'payments')).json().error.message, 'Online payments needs Customers, Products and Inventory. Add them first.');

  const yes = await subscribe(t, 'inventory', true);
  assert.deepEqual([yes.statusCode, yes.json().added], [200, ['customers', 'products', 'inventory']]);
  const rows = (await apps(t)).filter((a) => a.installed);
  assert.deepEqual(rows.map((a) => [a.slug, a.status, a.access]), [['customers', 'trial', 'full'], ['products', 'trial', 'full'], ['inventory', 'trial', 'full']]);
  const days = (Date.parse(rows[0]!.trialEndsAt!) - Date.now()) / 86_400_000;
  assert.ok(days > 13.9 && days <= 14, `trial ends in ${days} days`);
  assert.deepEqual(await mirror(t), ['customers', 'products', 'inventory']);
  assert.equal((await call('GET', '/v1/apps/inventory/orders', t.accessToken)).statusCode, 200);   // through the gateway to the real Inventory app
  assert.deepEqual((await subscribe(t, 'inventory')).json().added, []);   // already on: nothing changes

  const blocked = await cancel(t, 'customers');
  assert.deepEqual([blocked.statusCode, blocked.json().error.code, blocked.json().error.message], [409, 'app_has_dependents', 'Inventory uses Customers. Turn it off first.']);
  const sp = await salesperson(t.tenantId, 'sp-mk2');
  assert.equal((await call('POST', '/v1/marketplace/apps/inventory/subscribe', sp, {})).statusCode, 403);   // only people who manage apps
  assert.equal((await subscribe(t, 'nonsense')).statusCode, 404);
  assert.equal((await call('POST', '/v1/marketplace/apps/inventory/subscribe', t.accessToken, { extra: 1 })).statusCode, 400);

  assert.deepEqual((await cancel(t, 'inventory')).json(), { slug: 'inventory', cancelled: true, endsAt: null });
  assert.deepEqual((await cancel(t, 'inventory')).json(), { slug: 'inventory', cancelled: false, endsAt: null });   // already off
  assert.equal((await cancel(t, 'customers')).statusCode, 200);
  assert.deepEqual(await mirror(t), ['products']);
  assert.equal((await call('GET', '/v1/customers', t.accessToken)).json().error.code, 'app_not_subscribed');
  const audits = (await admin.query(`SELECT action, after_data->>'slug' AS slug FROM audit_log WHERE tenant_id=$1 AND action LIKE 'app.%' ORDER BY created_at, id`, [t.tenantId])).rows;
  assert.equal(audits.filter((a) => a.action === 'app.subscribe').length, 3);
  assert.deepEqual(audits.filter((a) => a.action === 'app.cancel').map((a) => a.slug).sort(), ['customers', 'inventory']);
});

test('CANCEL KEEPS DATA: subscribing again brings everything back, as active (no second trial)', { skip }, async () => {
  const t = await newTenant('mk3');
  await subscribe(t, 'customers');
  const c = (await call('POST', '/v1/customers', t.accessToken, { businessName: 'Kept Traders' })).json();
  await cancel(t, 'customers');
  assert.equal((await call('GET', `/v1/customers/${c.id}`, t.accessToken)).statusCode, 403);
  assert.deepEqual((await subscribe(t, 'customers')).json().added, ['customers']);
  assert.equal((await call('GET', `/v1/customers/${c.id}`, t.accessToken)).json().business_name, 'Kept Traders');
  assert.equal((await apps(t)).find((a) => a.slug === 'customers')!.status, 'active');
});

test('READ-ONLY (lapsed subscription): reads work, writes are refused, background work for the app stops', { skip }, async () => {
  const t = await newTenant('mk4');
  await subscribe(t, 'customers');
  await admin.query(`UPDATE app_subscriptions SET status='read_only' WHERE tenant_id=$1 AND app_slug='customers'`, [t.tenantId]); // what billing (P6) will do
  assert.equal((await call('GET', '/v1/customers', t.accessToken)).statusCode, 200);
  const w = await call('POST', '/v1/customers', t.accessToken, { businessName: 'Nope' });
  assert.deepEqual([w.statusCode, w.json().error.code], [403, 'app_read_only']);
  assert.equal((await apps(t)).find((a) => a.slug === 'customers')!.access, 'read_only');
  assert.deepEqual((await call('GET', '/v1/workspace', t.accessToken)).json().apps, ['customers']);   // still in the menu
  const renew = await subscribe(t, 'customers');
  assert.deepEqual([renew.statusCode, renew.json().error.code], [409, 'app_renewal_needed']);
});

// Stock rules (off by default, reserve, release, never oversell) are the Inventory app's own: apps/inventory tests.

test('WHATSAPP APP: connecting needs the app; turning it off stops inbound processing', { skip }, async () => {
  const t = await newTenant('mk6');
  assert.equal((await call('POST', '/v1/whatsapp/accounts', t.accessToken, { phoneNumberId: '9999000011', wabaId: '123456789012', accessToken: 'EAAG-test-token-123456' })).statusCode, 403);
  await subscribe(t, 'whatsapp', true);
  assert.equal((await apps(t)).find((a) => a.slug === 'whatsapp')!.needsSetup, true);
  const phoneNumberId = `${Math.floor(1e14 + Math.random() * 8e14)}`;
  assert.equal((await call('POST', '/v1/whatsapp/accounts', t.accessToken, { phoneNumberId, wabaId: '123456789012', accessToken: 'EAAG-test-token-123456' })).statusCode, 201);
  const wa = (await apps(t)).find((a) => a.slug === 'whatsapp')!;
  assert.deepEqual([wa.installed, wa.connected, wa.needsSetup], [true, 1, false]);

  const hook = async (text: string) => {
    const raw = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ changes: [{ field: 'messages', value: { metadata: { phone_number_id: phoneNumberId }, contacts: [{ wa_id: '919800000001' }], messages: [{ id: `wamid.${randomUUID()}`, from: '919800000001', type: 'text', text: { body: text } }] } }] }] });
    const r = await app.inject({ method: 'POST', url: '/webhooks/whatsapp', payload: raw, headers: { 'content-type': 'application/json', 'x-hub-signature-256': `sha256=${createHmac('sha256', process.env.META_APP_SECRET!).update(raw).digest('hex')}` } });
    return r.json().results[0] as string;
  };
  assert.equal(await hook('hello'), 'unknown_contact');
  await cancel(t, 'whatsapp');
  assert.equal(await hook('hello again'), 'ignored_app_off');
  assert.equal((await h.storeQuery<{ n: number }>(t.tenantId, `SELECT count(*)::int n FROM wa_messages WHERE direction='in'`))[0]!.n, 1);   // in the WhatsApp app's store
});

test('BUSINESS PROFILE: GSTIN is validated; progress is reported; only admins change it', { skip }, async () => {
  const t = await newTenant('mk7');
  await subscribe(t, 'inventory', true);
  // invoices refused without it: apps/inventory tests (seller_state_missing)

  assert.equal((await call('PATCH', '/v1/business-profile', t.accessToken, { gstin: '27ABC' })).statusCode, 400);
  assert.equal((await call('PATCH', '/v1/business-profile', t.accessToken, { nothing: 1 })).statusCode, 400);
  const p = await call('PATCH', '/v1/business-profile', t.accessToken, { legalName: 'Acme Traders Pvt Ltd', gstin: '27abcde1234f1z5', address: { line1: '12 Market Road', city: 'Pune', pincode: '411001' } });
  assert.equal(p.statusCode, 200, p.body);
  assert.deepEqual([p.json().legalName, p.json().gstin], ['Acme Traders Pvt Ltd', '27ABCDE1234F1Z5']);
  assert.equal((await call('GET', '/v1/workspace', t.accessToken)).json().profileComplete, true);
  assert.equal((await call('PATCH', '/v1/business-profile', await salesperson(t.tenantId, 'sp-mk7'), { legalName: 'Hacked' })).statusCode, 403);
});

test('CONCURRENT SUBSCRIBES: the same app requested twice at once is added once', { skip }, async () => {
  const t = await newTenant('mk8');
  const rs = await Promise.all([subscribe(t, 'customers'), subscribe(t, 'customers'), subscribe(t, 'customers')]);
  assert.ok(rs.every((r) => r.statusCode === 200), rs.map((r) => r.body).join());
  assert.equal(rs.filter((r) => r.json().added.length === 1).length, 1);
  assert.equal((await admin.query('SELECT count(*)::int n FROM app_subscriptions WHERE tenant_id=$1', [t.tenantId])).rows[0].n, 1);
});

test('MIGRATION 015: Orders and Invoices become Inventory with the best status the workspace had; the old apps end', { skip: enabled && process.env.DATABASE_OWNER_URL ? false : 'no owner database' }, async () => {
  const { readFile } = await import('node:fs/promises');
  const sql = await readFile(new URL('../../../../../db/migrations/015_orders_invoices_into_inventory.sql', import.meta.url), 'utf8');
  const owner = createPool(process.env.DATABASE_OWNER_URL!, 1);
  try {
    const a = await newTenant('mk-m1'), b = await newTenant('mk-m2');
    const put = (t: Auth, slug: string, status: string) => admin.query(
      `INSERT INTO app_subscriptions (tenant_id, app_slug, status, source) VALUES ($1,$2,$3,'legacy') ON CONFLICT (tenant_id, app_slug) DO UPDATE SET status=EXCLUDED.status`, [t.tenantId, slug, status]);
    await put(a, 'orders', 'trial'); await put(a, 'invoices', 'active');                                // a: no Inventory yet
    await put(b, 'orders', 'active'); await put(b, 'inventory', 'read_only');                           // b: Inventory, but worse
    await owner.query(sql);
    const subs = async (t: Auth) => Object.fromEntries((await admin.query(`SELECT app_slug, status FROM app_subscriptions WHERE tenant_id=$1`, [t.tenantId])).rows.map((r) => [r.app_slug, r.status]));
    assert.deepEqual(await subs(a), { orders: 'cancelled', invoices: 'cancelled', inventory: 'active' });
    assert.deepEqual(await subs(b), { orders: 'cancelled', inventory: 'active' });
    assert.deepEqual(await mirror(a), ['inventory']);
    assert.equal((await owner.query(`SELECT count(*)::int n FROM apps WHERE slug IN ('orders','invoices') AND is_active`)).rows[0].n, 0);
    assert.ok(!(await apps(a)).some((x) => x.slug === 'orders' || x.slug === 'invoices'));             // not offered any more
    assert.equal((await subscribe(a, 'orders')).statusCode, 404);
  } finally { await owner.end(); }
});

test('OLD ROUTES (13f): orders, invoices, payments, ledger and stock answer 410 with the Inventory app address; payment links point to the Online payments app', { skip }, async () => {
  const t = await newTenant('mk-gone');
  await subscribe(t, 'inventory', true);
  const id = randomUUID();
  for (const [m, url, now] of [['GET', '/v1/orders', '/v1/apps/inventory/orders'], ['POST', '/v1/orders', '/v1/apps/inventory/orders'], ['POST', `/v1/orders/${id}/invoice`, '/v1/apps/inventory/orders/:id/invoice'],
    ['GET', `/v1/invoices/${id}/pdf`, '/v1/apps/inventory/invoices/:id/pdf'], ['POST', '/v1/payments/manual', '/v1/apps/inventory/payments'], ['GET', `/v1/customers/${id}/ledger`, '/v1/apps/inventory/customers/:id/ledger'],
    ['POST', '/v1/inventory/adjust', '/v1/apps/inventory/stock/adjust']] as const) {
    const r = await call(m, url, t.accessToken, m === 'POST' ? {} : undefined);
    assert.deepEqual([r.statusCode, r.json().error.code], [410, 'moved_to_inventory_app'], `${m} ${url}`);
    assert.ok(r.json().error.message.includes(now));
  }
  assert.equal((await app.inject({ method: 'GET', url: '/v1/orders' })).statusCode, 410);                             // nothing behind it, even without a login
  assert.equal((await call('POST', `/v1/invoices/${id}/payment-link`, t.accessToken, {})).json().error.code, 'moved_to_payments_app');   // P16: its own app
});
