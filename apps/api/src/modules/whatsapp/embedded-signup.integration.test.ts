// Integration tests (P33): WhatsApp Embedded Signup ("Connect with Facebook") against a fake Meta Graph API.
// The code exchange, checking the number with the business's own token, subscribing our app, registering the number,
// what is stored (token + PIN in the vault, the PIN never reaching the app), duplicates, failures, and disconnect.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { SecretVault } from '@crm/shared';
import { coreWithInventory, type CoreWithInventory } from '../../test-support/core-with-inventory.js';
import { MetaGraph } from './embedded-signup.js';

const enabled = !!process.env.DATABASE_URL && !!process.env.DATABASE_ADMIN_URL && !!process.env.DATABASE_OWNER_URL && !!process.env.META_APP_SECRET;
const skip = enabled ? false : 'no database / META_APP_SECRET configured';
const run = Date.now().toString(36);
const APP_ID = '1164472700000001', CONFIG_ID = '987650000000001';
const digits = (n: number) => Array.from({ length: n }, () => Math.floor(Math.random() * 10)).join('').replace(/^0/, '7');

/** A fake Graph API: codes -> business tokens, each token sees its own accounts and numbers; every call is recorded. */
class FakeMeta {
  codes = new Map<string, string>();                         // one-time code -> business token
  numbers = new Map<string, Map<string, string[]>>();        // token -> wabaId -> phone number ids
  calls: { method: string; path: string; token: string | null; body: unknown }[] = [];
  registerFails = false;
  catalogs = new Map<string, Set<string>>();                 // token -> catalog ids it may open
  businesses = new Map<string, string>();                    // token -> business id it may create catalogs in
  made: { business: string; name: string; id: string }[] = [];
  grant(wabaId: string, phoneNumberId: string) {
    const code = `code-${randomUUID()}`; const token = `EAAG-biz-${randomUUID()}`;
    this.codes.set(code, token); this.numbers.set(token, new Map([[wabaId, [phoneNumberId]]]));
    return { code, token };
  }
  fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(input));
    const path = u.pathname.replace(/^\/v\d+\.\d+\//, '');
    const token = (init?.headers as Record<string, string> | undefined)?.authorization?.replace('Bearer ', '') ?? null;
    const method = init?.method ?? 'GET';
    this.calls.push({ method, path, token, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const json = (status: number, b: unknown) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
    if (path === 'oauth/access_token') {
      assert.equal(u.searchParams.get('client_id'), APP_ID);
      assert.equal(u.searchParams.get('client_secret'), process.env.META_APP_SECRET);
      const t = this.codes.get(u.searchParams.get('code') ?? '');
      if (!t) return json(400, { error: { code: 100, message: 'Invalid verification code format. token=secret-ish' } });
      this.codes.delete(u.searchParams.get('code')!);        // single use, like Meta
      return json(200, { access_token: t, token_type: 'bearer' });
    }
    const wabas = token ? this.numbers.get(token) : undefined;
    if (!wabas) return json(401, { error: { code: 190, message: 'Invalid OAuth access token' } });
    let m;
    if ((m = path.match(/^(\d+)\/phone_numbers$/)) && method === 'GET') {
      const ids = wabas.get(m[1]!);
      if (!ids) return json(403, { error: { code: 200, message: 'no permission' } });
      return json(200, { data: ids.map((id) => ({ id, display_phone_number: '+91 98100 00001', verified_name: 'Shop Test' })) });
    }
    if ((m = path.match(/^(\d+)\/subscribed_apps$/))) return wabas.has(m[1]!) ? json(200, { success: true }) : json(403, { error: { code: 200 } });
    if ((m = path.match(/^(\d+)\/register$/))) {
      if (this.registerFails) return json(400, { error: { code: 133005, message: 'Two step verification PIN Mismatch' } });
      return [...wabas.values()].flat().includes(m[1]!) ? json(200, { success: true }) : json(403, { error: { code: 200 } });
    }
    // the subscriber's catalog: open one, create one in their business, switch on catalog + cart for a number
    if ((m = path.match(/^(\d+)\/owned_product_catalogs$/)) && method === 'POST') {
      if (this.businesses.get(token!) !== m[1]) return json(403, { error: { code: 200, message: 'no permission' } });
      const id = digits(15); const name = JSON.parse(String(init!.body)).name as string;
      this.made.push({ business: m[1]!, name, id }); this.catalogs.get(token!)?.add(id) ?? this.catalogs.set(token!, new Set([id]));
      return json(200, { id });
    }
    if ((m = path.match(/^(\d+)\/whatsapp_commerce_settings$/)) && method === 'POST')
      return [...wabas.values()].flat().includes(m[1]!) && u.searchParams.get('is_catalog_visible') === 'true' && u.searchParams.get('is_cart_enabled') === 'true' ? json(200, { success: true }) : json(403, { error: { code: 200 } });
    if ((m = path.match(/^(\d+)$/)) && method === 'GET' && u.searchParams.get('fields') === 'id,name')
      return this.catalogs.get(token!)?.has(m[1]!) ? json(200, { id: m[1], name: 'Shop Catalog' }) : json(403, { error: { code: 200 } });
    return json(404, { error: { code: 803 } });
  }) as typeof fetch;
  of(path: RegExp) { return this.calls.filter((c) => path.test(c.path)); }
}

class FakeSender {
  sent: { to: string; token: string; phoneNumberId: string }[] = [];
  async sendText(a: { accessToken: string; phoneNumberId: string; to: string; body: string }) { this.sent.push({ to: a.to, token: a.accessToken, phoneNumberId: a.phoneNumberId }); return { messageId: `wamid.out.${randomUUID()}` }; }
}

const meta = new FakeMeta();
const sender = new FakeSender();
let h: CoreWithInventory; let app: FastifyInstance;
before(async () => {
  if (!enabled) return;
  h = await coreWithInventory({ metaFetch: meta.fetch, whatsapp: { sender, catalogApi: { itemsBatch: async () => ({ handle: 'h', problems: [] }) } }, config: { META_APP_ID: APP_ID, META_ES_CONFIG_ID: CONFIG_ID } });
  app = h.core;
});
after(async () => { if (h) await h.close(); });

const call = (method: 'GET' | 'POST' | 'DELETE', url: string, tok: string, payload?: unknown) => app.inject({ method, url, payload: payload as object, headers: { authorization: `Bearer ${tok}` } });
async function newTenant(name: string) {
  const r = await app.inject({ method: 'POST', url: '/v1/auth/signup', payload: { email: `${name}-${run}@t.example`, password: 'correct-horse-battery', fullName: name, businessName: `${name} Co ${run}` } });
  assert.equal(r.statusCode, 201, r.body);
  const t = r.json() as { accessToken: string; tenantId: string };
  assert.equal((await call('POST', '/v1/marketplace/apps/whatsapp/subscribe', t.accessToken, { withDependencies: true })).statusCode, 200);
  return t;
}
const signup = (tok: string, b: object) => call('POST', '/v1/whatsapp/embedded-signup', tok, b);

test('ES: config for the browser has the public ids only; the manual form still works alongside', { skip }, async () => {
  const t = await newTenant('es0');
  const r = await call('GET', '/v1/whatsapp/embedded-signup', t.accessToken);
  assert.deepEqual(r.json(), { available: true, appId: APP_ID, configId: CONFIG_ID, graphVersion: h.config.META_GRAPH_VERSION });
  assert.ok(!r.body.includes(process.env.META_APP_SECRET!));
  // without all three values the button is not offered and the route says so
  const off = new MetaGraph({ appId: APP_ID, appSecret: 's', graphVersion: 'v21.0' });
  assert.deepEqual(off.publicConfig(), { available: false, appId: undefined, configId: undefined, graphVersion: 'v21.0' });
});

test('ES: a connected number: token exchanged, number checked with the business token, app subscribed, number registered with a PIN; messages flow with that token', { skip }, async () => {
  const t = await newTenant('es1');
  const waba = digits(15), phone = digits(15);
  const g = meta.grant(waba, phone);
  const before = meta.calls.length;
  const r = await signup(t.accessToken, { code: g.code, wabaId: waba, phoneNumberId: phone });
  assert.equal(r.statusCode, 201, r.body);
  assert.deepEqual([r.json().phone_number_id, r.json().waba_id, r.json().display_phone, r.json().webhook_subscribed, r.json().registered, r.json().verifiedName], [phone, waba, '+91 98100 00001', true, true, 'Shop Test']);
  const calls = meta.calls.slice(before);
  assert.deepEqual(calls.map((c) => `${c.method} ${c.path}`), ['GET oauth/access_token', `GET ${waba}/phone_numbers`, `POST ${waba}/subscribed_apps`, `POST ${phone}/register`]);
  assert.ok(calls.slice(1).every((c) => c.token === g.token));                       // the business's own token, never ours
  const pin = (calls[3]!.body as { pin: string }).pin;
  assert.match(pin, /^\d{6}$/);

  // stored: the token and PIN encrypted in the vault, the connection marked as made with Facebook
  const row = (await h.admin.query(`SELECT c.id, c.secret_enc, c.key_version, c.config FROM connections c JOIN wa_accounts wa ON wa.connection_id=c.id WHERE wa.phone_number_id=$1`, [phone])).rows[0];
  assert.equal(row.config.via, 'embedded_signup');
  assert.ok(!row.secret_enc.toString('latin1').includes(g.token));
  const vault = new SecretVault(h.config.MASTER_KEY);
  assert.deepEqual(JSON.parse(vault.decrypt(row.secret_enc, row.key_version, `${t.tenantId}:${row.id}`)), { accessToken: g.token, pin });

  // a message to the number reaches the workspace's WhatsApp app, which replies with the business token (and never sees the PIN)
  const from = '91' + digits(10);
  const raw = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ id: waba, changes: [{ field: 'messages', value: { messaging_product: 'whatsapp',
    metadata: { display_phone_number: '919810000001', phone_number_id: phone }, contacts: [{ profile: { name: 'X' }, wa_id: from }], messages: [{ from, id: `wamid.in.${randomUUID()}`, timestamp: '1', type: 'text', text: { body: 'hi' } }] } }] }] });
  const hook = await app.inject({ method: 'POST', url: '/webhooks/whatsapp', payload: raw, headers: { 'content-type': 'application/json', 'x-hub-signature-256': 'sha256=' + createHmac('sha256', process.env.META_APP_SECRET!).update(raw).digest('hex') } });
  assert.equal(hook.statusCode, 200, hook.body);
  assert.deepEqual(hook.json().results, ['unknown_contact']);                       // routed to the workspace's app (the sender is not a customer)
  const out = sender.sent.filter((s) => s.to === from);
  assert.ok(out.length >= 1);
  assert.deepEqual([out[0]!.token, out[0]!.phoneNumberId], [g.token, phone]);
});

test('ES: refused cases change nothing (bad code, a number the business did not give, a number already connected); Meta text never leaks', { skip }, async () => {
  const t = await newTenant('es2');
  const waba = digits(15), phone = digits(15);
  const bad = await signup(t.accessToken, { code: 'code-never-issued-xyz', wabaId: waba, phoneNumberId: phone });
  assert.deepEqual([bad.statusCode, bad.json().error.code], [400, 'signup_code_invalid']);
  assert.ok(!bad.body.includes('secret-ish'));

  const g = meta.grant(waba, phone);
  const other = digits(15);
  const before = meta.calls.length;
  const wrong = await signup(t.accessToken, { code: g.code, wabaId: waba, phoneNumberId: other });
  assert.deepEqual([wrong.statusCode, wrong.json().error.code], [403, 'number_not_granted']);
  assert.equal(meta.calls.slice(before).filter((c) => /subscribed_apps|register/.test(c.path)).length, 0);   // nothing changed at Meta
  assert.equal((await h.admin.query('SELECT 1 FROM wa_accounts WHERE phone_number_id = ANY($1)', [[phone, other]])).rowCount, 0);

  // connected in one workspace; another workspace (or the same) cannot take it, and Meta is not even asked
  const g2 = meta.grant(waba, phone);
  assert.equal((await signup(t.accessToken, { code: g2.code, wabaId: waba, phoneNumberId: phone })).statusCode, 201);
  const t2 = await newTenant('es2b');
  const g3 = meta.grant(waba, phone);
  const n = meta.calls.length;
  const dup = await signup(t2.accessToken, { code: g3.code, wabaId: waba, phoneNumberId: phone });
  assert.deepEqual([dup.statusCode, dup.json().error.code], [409, 'number_taken']);
  assert.equal(meta.calls.length, n);

  // not logged in: refused (the role check is the manual form's: integration.manage)
  assert.equal((await app.inject({ method: 'POST', url: '/v1/whatsapp/embedded-signup', payload: { code: 'x'.repeat(12), wabaId: waba, phoneNumberId: phone } })).statusCode, 401);
});

test('ES: when Meta does not register the number it is still connected, with a plain note and no PIN kept', { skip }, async () => {
  const t = await newTenant('es3');
  const waba = digits(15), phone = digits(15);
  const g = meta.grant(waba, phone);
  meta.registerFails = true;
  const r = await signup(t.accessToken, { code: g.code, wabaId: waba, phoneNumberId: phone });
  meta.registerFails = false;
  assert.equal(r.statusCode, 201, r.body);
  assert.equal(r.json().registered, false);
  assert.match(r.json().note, /WhatsApp Manager/);
  assert.ok(!r.body.includes('PIN Mismatch'));
  const row = (await h.admin.query(`SELECT c.id, c.secret_enc, c.key_version FROM connections c JOIN wa_accounts wa ON wa.connection_id=c.id WHERE wa.phone_number_id=$1`, [phone])).rows[0];
  assert.deepEqual(JSON.parse(new SecretVault(h.config.MASTER_KEY).decrypt(row.secret_enc, row.key_version, `${t.tenantId}:${row.id}`)), { accessToken: g.token });
});

test('ES: disconnect stops Meta sending (unsubscribe with the business token), forgets the token; a manual number is not touched at Meta', { skip }, async () => {
  const t = await newTenant('es4');
  const waba = digits(15), phone = digits(15);
  const g = meta.grant(waba, phone);
  const acc = (await signup(t.accessToken, { code: g.code, wabaId: waba, phoneNumberId: phone })).json();
  const n = meta.calls.length;
  assert.equal((await call('DELETE', `/v1/whatsapp/accounts/${acc.id}`, t.accessToken)).statusCode, 204);
  assert.deepEqual(meta.calls.slice(n).map((c) => [c.method, c.path, c.token]), [['DELETE', `${waba}/subscribed_apps`, g.token]]);
  const c = (await h.admin.query(`SELECT c.status, c.secret_enc FROM connections c JOIN wa_accounts wa ON wa.connection_id=c.id WHERE wa.id=$1`, [acc.id])).rows[0];
  assert.deepEqual([c.status, c.secret_enc], ['disconnected', null]);
  assert.equal((await call('DELETE', `/v1/whatsapp/accounts/${acc.id}`, t.accessToken)).statusCode, 404);

  // the number can be connected again later, by this or another workspace (P33 migration 018)
  const t2 = await newTenant('es4b');
  const g2 = meta.grant(waba, phone);
  assert.equal((await signup(t2.accessToken, { code: g2.code, wabaId: waba, phoneNumberId: phone })).statusCode, 201);
  assert.equal((await h.admin.query(`SELECT count(*)::int n FROM wa_accounts WHERE phone_number_id=$1 AND active`, [phone])).rows[0].n, 1);

  const manual = (await call('POST', '/v1/whatsapp/accounts', t.accessToken, { phoneNumberId: digits(15), wabaId: digits(15), accessToken: `EAAB-${randomUUID()}` })).json();
  const m = meta.calls.length;
  assert.equal((await call('DELETE', `/v1/whatsapp/accounts/${manual.id}`, t.accessToken)).statusCode, 204);
  assert.equal(meta.calls.length, m);
});

test('ES: the WhatsApp app is handed the token but never the PIN', { skip }, async () => {
  const t = await newTenant('es5');
  const waba = digits(15), phone = digits(15);
  const g = meta.grant(waba, phone);
  assert.equal((await signup(t.accessToken, { code: g.code, wabaId: waba, phoneNumberId: phone })).statusCode, 201);
  const conns = await h.waConnections(t.tenantId);
  const mine = conns.find((c) => (c.config as { phoneNumberId?: string }).phoneNumberId === phone)!;
  assert.deepEqual(mine.secrets, { accessToken: g.token });
});

test('CATALOG done for the subscriber: the catalog chosen in the popup, else a new one in their business; catalog + cart switched on; a catalog we cannot open is reported, the number still connects', { skip }, async () => {
  // 1. chosen in the popup
  const t1 = await newTenant('escat1');
  const w1 = digits(15), p1 = digits(15), cat = digits(15);
  const g1 = meta.grant(w1, p1); meta.catalogs.set(g1.token, new Set([cat]));
  const r1 = await call('POST', '/v1/whatsapp/embedded-signup', t1.accessToken, { code: g1.code, wabaId: w1, phoneNumberId: p1, businessId: '1489436300000001', catalogIds: [cat] });
  assert.equal(r1.statusCode, 201, r1.body);
  assert.deepEqual(r1.json().catalog, { catalogId: cat, name: 'Shop Catalog', made: false, commerce: true, problem: null });
  assert.equal(meta.of(new RegExp(`^${p1}/whatsapp_commerce_settings$`)).length, 1);
  const page1 = (await call('GET', '/v1/apps/whatsapp/catalog', t1.accessToken)).json();
  assert.deepEqual([page1.auto.catalogId, page1.auto.made, page1.auto.commerceEnabled, page1.catalogId], [cat, false, true, cat]);

  // 2. none chosen: One makes one in the subscriber's own business, named after the workspace
  const t2 = await newTenant('escat2');
  const w2 = digits(15), p2 = digits(15), biz = digits(16);
  const g2 = meta.grant(w2, p2); meta.businesses.set(g2.token, biz);
  const r2 = await call('POST', '/v1/whatsapp/embedded-signup', t2.accessToken, { code: g2.code, wabaId: w2, phoneNumberId: p2, businessId: biz });
  assert.equal(r2.statusCode, 201, r2.body);
  const made = meta.made.at(-1)!;
  assert.deepEqual([made.business, made.name], [biz, `One – escat2 Co ${run}`]);
  assert.deepEqual([r2.json().catalog.catalogId, r2.json().catalog.made, r2.json().catalog.commerce], [made.id, true, true]);

  // 3. a catalog id we cannot open and no business to create in: reported; the number is connected anyway
  const t3 = await newTenant('escat3');
  const w3 = digits(15), p3 = digits(15);
  const g3 = meta.grant(w3, p3);
  const r3 = await call('POST', '/v1/whatsapp/embedded-signup', t3.accessToken, { code: g3.code, wabaId: w3, phoneNumberId: p3, catalogIds: [digits(15)] });
  assert.equal(r3.statusCode, 201, r3.body);
  assert.deepEqual([r3.json().catalog.catalogId, r3.json().catalog.problem], [null, 'catalog_not_reachable']);
  assert.equal((await call('GET', '/v1/apps/whatsapp/catalog', t3.accessToken)).json().auto.problem, 'catalog_not_reachable');
  // a bad id from the browser is refused up front
  assert.equal((await call('POST', '/v1/whatsapp/embedded-signup', t3.accessToken, { code: 'code-xyz-1234567', wabaId: w3, phoneNumberId: p3, catalogIds: ['abc'] })).statusCode, 400);
});
