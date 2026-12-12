// Integration tests: Meta webhook security, tenant routing, customer identification, order bot, consent, delivery status, inbox.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import type { Pool } from '@crm/db';
import type { loadConfig } from '@crm/shared';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { coreWithInventory, type CoreWithInventory } from '../../test-support/core-with-inventory.js';
import { hashPassword } from '../identity/password.js';
import { parseMetaWebhook, verifyMetaSignature } from './meta.js';
import { pokeWhatsAppFlush } from './routes.js';

const enabled = !!process.env.DATABASE_URL && !!process.env.DATABASE_ADMIN_URL && !!process.env.DATABASE_OWNER_URL && !!process.env.META_APP_SECRET;
const skip = enabled ? false : 'no database / META_APP_SECRET configured';
const run = Date.now().toString(36);
const PW = 'correct-horse-battery';
const APP_SECRET = process.env.META_APP_SECRET ?? 'x';
const VERIFY = process.env.META_WEBHOOK_VERIFY_TOKEN ?? 'x';

/** the WhatsApp app's own error classes, so it treats the failures as Meta's (apps/whatsapp/src/meta.ts) */
let TransientSendError: new (m: string) => Error; let PermanentSendError: new (m: string) => Error;
class FakeSender {
  sent: { to: string; body: string; token: string; phoneNumberId: string }[] = [];
  mode: 'ok' | 'transient' | 'permanent' = 'ok';
  async sendText(a: { accessToken: string; phoneNumberId: string; to: string; body: string }) {
    if (this.mode === 'transient') throw new TransientSendError('temporary');
    if (this.mode === 'permanent') throw new PermanentSendError('invalid recipient');
    this.sent.push({ to: a.to, body: a.body, token: a.accessToken, phoneNumberId: a.phoneNumberId });
    return { messageId: `wamid.out.${randomUUID()}` };
  }
  templates: { to: string; token: string; template: { name: string; language: string; components: any[] } }[] = [];
  async sendTemplate(a: { accessToken: string; phoneNumberId: string; to: string; template: { name: string; language: string; components: any[] } }) {
    this.templates.push({ to: a.to, token: a.accessToken, template: a.template });
    return { messageId: `wamid.tpl.${randomUUID()}` };
  }
}
const sender = new FakeSender();
/** Meta's Template API, per WhatsApp Business Account (P40) */
const metaTemplates: Record<string, { id: string; name: string; language: string; category: string; status: string; components: unknown[] }[]> = {};
const templateCalls: { op: string; token: string; wabaId?: string; name?: string; components?: any[] }[] = [];
let tplId = Number(`8${String(Date.now()).slice(-8)}`);
const templateApi = {
  list: async (a: { accessToken: string; wabaId: string }) => { templateCalls.push({ op: 'list', token: a.accessToken, wabaId: a.wabaId }); return metaTemplates[a.wabaId] ?? []; },
  create: async (a: { accessToken: string; wabaId: string; name: string; language: string; category: string; components: any[] }) => {
    templateCalls.push({ op: 'create', token: a.accessToken, wabaId: a.wabaId, name: a.name, components: a.components });
    const t = { id: String(tplId++), name: a.name, language: a.language, category: a.category, status: 'PENDING', components: a.components };
    (metaTemplates[a.wabaId] ??= []).push(t); return { id: t.id, status: 'PENDING', category: a.category };
  },
  edit: async () => {}, remove: async () => {}
};
let app: FastifyInstance;
let admin: Pool;
let config: ReturnType<typeof loadConfig>;
let h: CoreWithInventory;   // orders and stock live in the Inventory app

before(async () => {
  if (!enabled) return;
  ({ TransientSendError, PermanentSendError } = await import(fileURLToPath(new URL('../../../../whatsapp/dist/meta.js', import.meta.url))));
  h = await coreWithInventory({ whatsapp: { sender, templateApi } });
  app = h.core; admin = h.admin; config = h.config;
});
after(async () => { if (h) await h.close(); });

type Auth = { accessToken: string; tenantId: string };
const call = (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, tok: string, payload?: unknown, headers: Record<string, string> = {}) =>
  app.inject({ method, url, payload: payload as object, headers: { authorization: `Bearer ${tok}`, ...headers } });
const digits = (n: number) => Array.from({ length: n }, () => Math.floor(Math.random() * 10)).join('').replace(/^0/, '7');

async function newTenant(name: string): Promise<Auth> {
  const r = await app.inject({ method: 'POST', url: '/v1/auth/signup', payload: { email: `${name}-${run}@t.example`, password: PW, fullName: name, businessName: `${name} Co ${run}` } });
  assert.equal(r.statusCode, 201, r.body);
  return r.json();
}
async function userWithRole(tenantId: string, role: string, name: string) {
  const email = `${name}-${run}@t.example`;
  const u = (await admin.query('INSERT INTO users (email, password_hash, full_name) VALUES ($1,$2,$3) RETURNING id', [email, await hashPassword(PW), name])).rows[0];
  await admin.query('INSERT INTO memberships (tenant_id, user_id, role_id) VALUES ($1,$2,(SELECT id FROM roles WHERE tenant_id=$1 AND name=$3))', [tenantId, u.id, role]);
  const l = await app.inject({ method: 'POST', url: '/v1/auth/login', payload: { email, password: PW } });
  return { token: l.json().accessToken as string, userId: u.id as string };
}

const payload = (phoneNumberId: string, from: string, text: string | null, id = `wamid.in.${randomUUID()}`, type = 'text') => ({
  object: 'whatsapp_business_account',
  entry: [{ id: 'WABA', changes: [{ field: 'messages', value: {
    messaging_product: 'whatsapp', metadata: { display_phone_number: '15550001111', phone_number_id: phoneNumberId },
    contacts: [{ profile: { name: 'Test User' }, wa_id: from }],
    messages: [{ from, id, timestamp: '1', type, ...(text !== null ? { text: { body: text } } : {}) }]
  } }] }]
});
const sign = (raw: string, secret = APP_SECRET) => 'sha256=' + createHmac('sha256', secret).update(raw).digest('hex');
const hook = (body: unknown, secret = APP_SECRET) => {
  const raw = JSON.stringify(body);
  return app.inject({ method: 'POST', url: '/webhooks/whatsapp', payload: raw, headers: { 'content-type': 'application/json', 'x-hub-signature-256': sign(raw, secret) } });
};

/** tenant + connected number + stocked product + registered customer; `say()` simulates the customer messaging in. */
async function setup(name: string, productExtra: object = {}, customerExtra: object = {}) {
  const t = await newTenant(name);
  const phoneNumberId = digits(15);
  const conn = await call('POST', '/v1/whatsapp/accounts', t.accessToken, { phoneNumberId, wabaId: digits(12), displayPhone: '+15550001111', accessToken: `EAAB-${randomUUID()}` });
  assert.equal(conn.statusCode, 201, conn.body);
  const prod = (await call('POST', '/v1/products', t.accessToken, { sku: `SKU${digits(4)}`, name: 'Basmati Rice', basePrice: 100, taxRate: 5, ...productExtra })).json();
  assert.equal((await h.invCall('PUT', '/settings', t.tenantId, { stockTracking: true })).statusCode, 200);
  assert.equal((await h.invCall('POST', '/stock/adjust', t.tenantId, { productId: prod.id, qty: 100, type: 'opening', reason: 'opening stock' })).statusCode, 200);
  const from = '91' + digits(10);
  const cust = (await call('POST', '/v1/customers', t.accessToken, { businessName: `Shop ${name}`, whatsappNumber: `+${from}`, ...customerExtra })).json();
  assert.ok(cust.id, JSON.stringify(cust));
  const say = async (text: string, o: { from?: string; id?: string } = {}) => {
    const before = sender.sent.length;
    const r = await hook(payload(phoneNumberId, o.from ?? from, text, o.id));
    assert.equal(r.statusCode, 200, r.body);
    return { res: r.json() as { results: string[] }, replies: sender.sent.slice(before).filter((m) => m.to === (o.from ?? from)).map((m) => m.body) };
  };
  return { t, phoneNumberId, prod, cust, from, say, conn: conn.json() };
}
const orders = async (t: Auth) => (await h.invCall('GET', '/orders?limit=100', t.tenantId)).json().data as { id: string; source: string; status: string; customer_id: string }[];
const reserved = async (t: Auth, productId: string) => (await h.invCall('GET', `/stock/${productId}`, t.tenantId)).json().reserved as string;

// ------------------------------------------------------------------ pure adapter bits
test('adapter: signature verification and tolerant parsing', { skip }, () => {
  const raw = '{"a":1}';
  assert.equal(verifyMetaSignature(raw, sign(raw), APP_SECRET), true);
  assert.equal(verifyMetaSignature(raw, sign(raw, 'other-secret'), APP_SECRET), false);
  assert.equal(verifyMetaSignature(raw, undefined, APP_SECRET), false);
  assert.equal(verifyMetaSignature(raw, 'sha256=short', APP_SECRET), false);
  assert.equal(verifyMetaSignature(raw + ' ', sign(raw), APP_SECRET), false);
  assert.deepEqual(parseMetaWebhook({ object: 'page' }), { messages: [], statuses: [], templates: [] });
  assert.deepEqual(parseMetaWebhook(null), { messages: [], statuses: [], templates: [] });
  // template changes (P40): routed by the WhatsApp Business Account (entry.id); Meta's shapes for status, quality, category
  assert.deepEqual(parseMetaWebhook({ object: 'whatsapp_business_account', entry: [{ id: '102290129340398', changes: [
    { field: 'message_template_status_update', value: { event: 'REJECTED', message_template_id: 806312974732579, message_template_name: 'order_confirmed', message_template_language: 'en-US', reason: 'INVALID_FORMAT', rejection_info: { reason: 'x', recommendation: 'Remove the variable at the end' } } },
    { field: 'message_template_quality_update', value: { previous_quality_score: 'GREEN', new_quality_score: 'YELLOW', message_template_id: 806312974732579, message_template_name: 'order_confirmed', message_template_language: 'en_US' } },
    { field: 'template_category_update', value: { message_template_id: 806312974732579, message_template_name: 'order_confirmed', message_template_language: 'en_US', previous_category: 'UTILITY', new_category: 'MARKETING' } },
    { field: 'message_template_status_update', value: { event: 'APPROVED', message_template_id: 'not-a-number' } }] }] }).templates, [
    { wabaId: '102290129340398', field: 'status', templateId: '806312974732579', name: 'order_confirmed', language: 'en_US', event: 'REJECTED', reason: 'INVALID_FORMAT', detail: 'Remove the variable at the end' },
    { wabaId: '102290129340398', field: 'quality', templateId: '806312974732579', name: 'order_confirmed', language: 'en_US', quality: 'YELLOW' },
    { wabaId: '102290129340398', field: 'category', templateId: '806312974732579', name: 'order_confirmed', language: 'en_US', category: 'MARKETING' }]);
  const p = parseMetaWebhook(payload('123', '9199', 'hi', 'wamid.1'));
  assert.deepEqual([p.messages[0]!.id, p.messages[0]!.from, p.messages[0]!.text, p.messages[0]!.profileName], ['wamid.1', '9199', 'hi', 'Test User']);
});

// ------------------------------------------------------------------ webhook security
test('webhook handshake and signature: wrong token/signature are refused and store nothing', { skip }, async () => {
  const ok = await app.inject({ method: 'GET', url: `/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=${VERIFY}&hub.challenge=12345` });
  assert.deepEqual([ok.statusCode, ok.body], [200, '12345']);
  assert.equal((await app.inject({ method: 'GET', url: '/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=wrong-token&hub.challenge=1' })).statusCode, 403);
  assert.equal((await app.inject({ method: 'GET', url: '/webhooks/whatsapp' })).statusCode, 403);

  const s = await setup('wh1');
  const body = payload(s.phoneNumberId, s.from, 'hi');
  assert.equal((await hook(body, 'wrong-secret')).statusCode, 401);
  const raw = JSON.stringify(body);
  assert.equal((await app.inject({ method: 'POST', url: '/webhooks/whatsapp', payload: raw, headers: { 'content-type': 'application/json' } })).statusCode, 401);
  assert.equal((await app.inject({ method: 'POST', url: '/webhooks/whatsapp', payload: raw.replace('hi', 'hacked'), headers: { 'content-type': 'application/json', 'x-hub-signature-256': sign(raw) } })).statusCode, 401);
  assert.equal((await h.storeQuery(s.t.tenantId, `SELECT 1 FROM pg_tables WHERE tablename='wa_conversations'`)).length ? (await h.storeQuery<{ n: number }>(s.t.tenantId, 'SELECT count(*)::int AS n FROM wa_conversations'))[0]!.n : 0, 0);
});

test('unknown business number is ignored (nothing created, nothing sent)', { skip }, async () => {
  const before = sender.sent.length;
  const r = await hook(payload(digits(15), '919999999999', 'hi'));
  assert.equal(r.statusCode, 200);
  assert.deepEqual(r.json().results, ['ignored_unknown_number']);
  assert.equal(sender.sent.length, before);
});

// ------------------------------------------------------------------ identification + replies
test('known customer: menu reply is sent with the tenant token to the right number; conversation, consent and logs are stored', { skip }, async () => {
  const s = await setup('wa1');
  const { res, replies } = await s.say('hi');
  assert.deepEqual(res.results, ['handled']);
  assert.match(replies[0]!, /Shop wa1/);
  const sent = sender.sent.at(-1)!;
  assert.deepEqual([sent.to, sent.phoneNumberId], [s.from, s.phoneNumberId]);
  assert.match(sent.token, /^EAAB-/);

  const conv = await h.storeQuery<{ id: string; customer_id: string; open: boolean }>(s.t.tenantId, 'SELECT id, customer_id, window_expires_at > now() AS open FROM wa_conversations');
  assert.deepEqual([conv.length, conv[0]!.customer_id, conv[0]!.open], [1, s.cust.id, true]);
  const msgs = await h.storeQuery<{ direction: string; status: string }>(s.t.tenantId, 'SELECT direction, status FROM wa_messages WHERE conversation_id=$1 ORDER BY created_at, id', [conv[0]!.id]);
  assert.deepEqual(msgs.map((m) => [m.direction, m.status]), [['in', 'delivered'], ['out', 'sent']]);
  const consent = await h.storeQuery(s.t.tenantId, `SELECT status, source FROM wa_consents WHERE customer_id=$1`, [s.cust.id]);
  assert.deepEqual(consent, [{ status: 'opted_in', source: 'inbound_message' }]);
});

test('unknown sender: polite reply, NO customer created, team is notified via outbox, nothing about pricing is revealed', { skip }, async () => {
  const s = await setup('wa2');
  const stranger = '91' + digits(10);
  const { res, replies } = await s.say('price rice', { from: stranger });
  assert.deepEqual(res.results, ['unknown_contact']);
  assert.match(replies[0]!, /not registered/);
  assert.ok(!replies[0]!.includes('100'));
  const custs = (await call('GET', '/v1/customers', s.t.accessToken)).json().data;
  assert.equal(custs.length, 1);
  const ev = await h.storeQuery(s.t.tenantId, `SELECT payload FROM wa_outbox WHERE event_type='whatsapp.unknown_contact'`);   // the app's outbox -> core's event bus
  assert.equal(ev.length, 1);
});

// ------------------------------------------------------------------ pricing privacy
test('PRICE PRIVACY: each customer sees only their own price; other customers/tenants never leak into replies', { skip }, async () => {
  const s = await setup('wa3');
  // second customer in the same tenant with a secret negotiated price
  const from2 = '91' + digits(10);
  const c2 = (await call('POST', '/v1/customers', s.t.accessToken, { businessName: 'VIP Shop', whatsappNumber: `+${from2}` })).json();
  await call('POST', '/v1/customer-prices', s.t.accessToken, { customerId: c2.id, productId: s.prod.id, price: 61.37 });
  // third customer excluded from the product
  const from3 = '91' + digits(10);
  const c3 = (await call('POST', '/v1/customers', s.t.accessToken, { businessName: 'Blocked Shop', whatsappNumber: `+${from3}` })).json();
  await call('POST', '/v1/customer-prices', s.t.accessToken, { customerId: c3.id, productId: s.prod.id, isExcluded: true });
  // another tenant with its own price for the same SKU name
  const other = await setup('wa3x', { basePrice: 77.77 });

  const mine = (await s.say('price basmati')).replies[0]!;
  const vip = (await s.say('price basmati', { from: from2 })).replies[0]!;
  const blocked = (await s.say('price basmati', { from: from3 })).replies[0]!;
  assert.match(mine, /₹100\.00/);
  assert.match(vip, /₹61\.37/);
  assert.ok(!mine.includes('61.37') && !mine.includes('77.77'));
  assert.ok(!vip.includes('100.00') && !vip.includes('77.77'));
  assert.match(blocked, /No products found/);                      // excluded products aren't even listed
  assert.match((await s.say(`add ${s.prod.sku} 2`, { from: from3 })).replies[0]!, /not available for this customer/);
  assert.ok(!(await other.say('price basmati')).replies[0]!.includes('100.00'));
});

// ------------------------------------------------------------------ ordering
test('ORDER FLOW: add → cart → confirm creates a server-priced WhatsApp order for the verified customer', { skip }, async () => {
  const s = await setup('wa4', { minOrderQty: 5 });
  assert.match((await s.say(`add ${s.prod.sku} 2`)).replies[0]!, /Minimum order quantity/);
  assert.match((await s.say(`add ${s.prod.sku} 5`)).replies[0]!, /Added 5/);
  assert.match((await s.say(`add ${s.prod.sku} 5`)).replies[0]!, /Added 5/); // merges to 10
  const cart = (await s.say('cart')).replies[0]!;
  assert.match(cart, /10 × ₹100\.00 = ₹1050\.00/);                       // 1000 + 5% GST, priced by the server

  const wamid = `wamid.in.${randomUUID()}`;
  const done = await s.say('confirm', { id: wamid });
  assert.deepEqual(done.res.results, ['order_created']);
  assert.match(done.replies[0]!, /Order ORD-\d{5} received/);
  const list = await orders(s.t);
  assert.equal(list.length, 1);
  assert.equal((await call('GET', '/v1/workspace', s.t.accessToken)).json().counts.orders, 1);   // counts come from the Inventory app
  assert.deepEqual([list[0]!.source, list[0]!.status, list[0]!.customer_id], ['whatsapp', 'confirmed', s.cust.id]);
  const o = (await h.invCall('GET', `/orders/${list[0]!.id}`, s.t.tenantId)).json();
  assert.deepEqual([o.total, o.external_ref, o.created_by, o.lines[0].unit_price], ['1050.00', wamid, null, '100.00']);
  assert.equal(await reserved(s.t, s.prod.id), '10.000');

  assert.match((await s.say('cart')).replies[0]!, /empty/);               // cart cleared
  assert.match((await s.say('confirm')).replies[0]!, /empty/);
  assert.match((await s.say('status')).replies[0]!, /confirmed – ₹1050\.00/);
});

test('IDEMPOTENCY: a re-delivered or parallel-duplicated "confirm" webhook can never create two orders', { skip }, async () => {
  const s = await setup('wa5');
  await s.say(`add ${s.prod.sku} 3`);
  const wamid = `wamid.in.${randomUUID()}`;
  const body = payload(s.phoneNumberId, s.from, 'confirm', wamid);
  const rs = await Promise.all([1, 2, 3, 4, 5].map(() => hook(body)));
  assert.ok(rs.every((r) => r.statusCode === 200));
  const results = rs.flatMap((r) => r.json().results as string[]).sort();
  assert.equal(results.filter((x) => x === 'order_created').length, 1);
  assert.equal((await orders(s.t)).length, 1);
  assert.equal(await reserved(s.t, s.prod.id), '3.000');
  assert.deepEqual((await hook(body)).json().results, ['duplicate']);
  const inbound = (await h.storeQuery<{ n: number }>(s.t.tenantId, `SELECT count(*)::int AS n FROM wa_messages WHERE provider_message_id=$1`, [wamid]))[0]!.n;
  assert.equal(inbound, 1);
});

test('refused orders are explained, leave no trace, and do not break the conversation log', { skip }, async () => {
  const s = await setup('wa6');
  await s.say(`add ${s.prod.sku} 500`);
  const r = await s.say('confirm');
  assert.match(r.replies[0]!, /Insufficient stock/);
  assert.equal((await orders(s.t)).length, 0);
  assert.equal(await reserved(s.t, s.prod.id), '0.000');
  assert.equal((await s.say('cart')).replies[0]!.includes('500'), true); // cart kept so the customer can adjust
  const logged = (await h.storeQuery<{ n: number }>(s.t.tenantId, `SELECT count(*)::int AS n FROM wa_messages WHERE direction='in'`))[0]!.n;
  assert.equal(logged, 3);

  // credit block: generic message (no internal numbers), no order
  const c = await setup('wa6b', {}, { creditLimit: 10, creditPolicy: 'block' });
  await c.say(`add ${c.prod.sku} 1`);
  const blocked = (await c.say('confirm')).replies[0]!;
  assert.match(blocked, /Our team will contact you/);
  assert.ok(!/credit|limit|10/.test(blocked));
  assert.equal((await orders(c.t)).length, 0);

  // approval policy: order goes through but waits
  const a = await setup('wa6c', {}, { creditLimit: 10, creditPolicy: 'approval' });
  await a.say(`add ${a.prod.sku} 1`);
  const pending = (await a.say('confirm')).replies[0]!;
  assert.match(pending, /waiting for approval/);
  assert.equal((await orders(a.t))[0]!.status, 'pending_approval');
});

test('free text, SQL-ish input and unsupported message types are handled safely', { skip }, async () => {
  const s = await setup('wa7');
  assert.match((await s.say("price '; DROP TABLE products; --")).replies[0]!, /No products found/);
  assert.match((await s.say('price %%')).replies[0]!, /No products found/);      // LIKE wildcards are escaped (would match everything otherwise)
  assert.match((await s.say('price _')).replies[0]!, /Tell me what to look for/);
  assert.match((await s.say('add')).replies[0]!, /Usage/);
  assert.match((await s.say(`add ${s.prod.sku} -3`)).replies[0]!, /Usage/);
  assert.match((await s.say(`add ${s.prod.sku} 1e9`)).replies[0]!, /Usage/);
  assert.match((await s.say('gibberish words')).replies[0]!, /didn't understand/);
  const img = await hook(payload(s.phoneNumberId, s.from, null, undefined, 'image'));
  assert.deepEqual(img.json().results, ['unsupported_type']);
  assert.equal((await orders(s.t)).length, 0);
});

// ------------------------------------------------------------------ consent
test('STOP / START: no messages after opt-out until the customer opts back in', { skip }, async () => {
  const s = await setup('wa8');
  await s.say('hi');                       // first contact records the implicit opt-in
  const stop = await s.say('STOP');
  assert.deepEqual(stop.res.results, ['opted_out']);
  assert.match(stop.replies[0]!, /unsubscribed/);                      // the confirmation itself is allowed
  const silent = await s.say('price rice');
  assert.deepEqual(silent.res.results, ['ignored_opted_out']);
  assert.equal(silent.replies.length, 0);

  // a staff message to an opted-out customer is refused at send time
  const conv = (await h.storeQuery<{ id: string }>(s.t.tenantId, 'SELECT id FROM wa_conversations'))[0]!.id;
  const staff = await call('POST', `/v1/apps/whatsapp/conversations/${conv}/messages`, s.t.accessToken, { text: 'Offer for you!' });
  assert.deepEqual([staff.json().status, staff.json().error], ['failed', 'customer_opted_out']);

  const start = await s.say('START');
  assert.deepEqual(start.res.results, ['opted_in']);
  assert.match((await s.say('hi')).replies[0]!, /Hello/);
  const hist = await h.storeQuery<{ status: string }>(s.t.tenantId, `SELECT status, source FROM wa_consents WHERE customer_id=$1 ORDER BY recorded_at, id`, [s.cust.id]);
  assert.deepEqual(hist.map((h) => h.status), ['opted_in', 'opted_out', 'opted_in']);
});

// ------------------------------------------------------------------ delivery receipts
test('delivery statuses only move forward; failures are recorded', { skip }, async () => {
  const s = await setup('wa9');
  await s.say('hi');
  const out = (await h.storeQuery<{ id: string; provider_message_id: string }>(s.t.tenantId, `SELECT id, provider_message_id FROM wa_messages WHERE direction='out'`))[0]!;
  const status = (st: string) => hook({ object: 'whatsapp_business_account', entry: [{ changes: [{ value: { metadata: { phone_number_id: s.phoneNumberId }, statuses: [{ id: out.provider_message_id, status: st }] } }] }] });
  const cur = async () => (await h.storeQuery<{ status: string }>(s.t.tenantId, 'SELECT status FROM wa_messages WHERE id=$1', [out.id]))[0]!.status;
  assert.equal((await status('delivered')).statusCode, 200);
  assert.equal(await cur(), 'delivered');
  await status('read');
  assert.equal(await cur(), 'read');
  await status('delivered');            // late, out-of-order
  await status('sent');
  assert.equal(await cur(), 'read');
});

// ------------------------------------------------------------------ outbound reliability
test('send failures: transient errors retry then succeed; permanent errors fail; nothing is sent twice', { skip }, async () => {
  const s = await setup('wa10');
  sender.mode = 'transient';
  try {
    const r = await s.say('hi');
    assert.equal(r.replies.length, 0);
    const m = (await h.storeQuery<{ status: string; attempts: number }>(s.t.tenantId, `SELECT status, attempts FROM wa_messages WHERE direction='out'`))[0]!;
    assert.deepEqual([m.status, m.attempts], ['queued', 1]);
  } finally { sender.mode = 'ok'; }
  const before = sender.sent.length;
  assert.ok((await pokeWhatsAppFlush(h.opDeps)) >= 1);                                   // the worker's retry (other tests' workspaces may be in the run)
  assert.equal(sender.sent.filter((x) => x.to === s.from).length >= 1, true);
  const again = sender.sent.length;
  await pokeWhatsAppFlush(h.opDeps);                                                      // already sent: not again
  assert.equal(sender.sent.filter((x, n) => n >= again && x.to === s.from).length, 0);
  assert.equal(sender.sent.filter((x, n) => n >= before && x.to === s.from).length, 1);

  sender.mode = 'permanent';
  try {
    await s.say('menu');
    const m = (await h.storeQuery<{ status: string; error: string }>(s.t.tenantId, `SELECT status, error FROM wa_messages WHERE direction='out' ORDER BY created_at DESC LIMIT 1`))[0]!;
    assert.deepEqual([m.status, m.error], ['failed', 'invalid recipient']);
  } finally { sender.mode = 'ok'; }

  // the 24h service window is enforced at send time: free text outside it is refused (templates are not built yet)
  await h.storeQuery(s.t.tenantId, `UPDATE wa_conversations SET window_expires_at = now() - interval '1 hour'`);
  const conv = (await h.storeQuery<{ id: string }>(s.t.tenantId, 'SELECT id FROM wa_conversations'))[0]!.id;
  assert.equal((await call('POST', `/v1/apps/whatsapp/conversations/${conv}/messages`, s.t.accessToken, { text: 'late message' })).statusCode, 422);
});

// ------------------------------------------------------------------ connect / disconnect / isolation
test('ISOLATION: numbers belong to one tenant; inbox and accounts are private; disconnect stops processing', { skip }, async () => {
  const a = await setup('wa11a');
  const b = await newTenant('wa11b');
  const dup = await call('POST', '/v1/whatsapp/accounts', b.accessToken, { phoneNumberId: a.phoneNumberId, wabaId: digits(12), accessToken: `EAAB-${randomUUID()}` });
  assert.equal(dup.statusCode, 409);                                    // can't hijack another tenant's number
  assert.equal((await call('GET', '/v1/whatsapp/accounts', b.accessToken)).json().data.length, 0);
  assert.equal((await call('DELETE', `/v1/whatsapp/accounts/${(await call('GET', '/v1/whatsapp/accounts', a.t.accessToken)).json().data[0].id}`, b.accessToken)).statusCode, 404);

  await a.say('hi');
  const convA = (await call('GET', '/v1/apps/whatsapp/conversations', a.t.accessToken)).json().data;
  assert.equal(convA.length, 1);
  assert.equal((await call('GET', '/v1/apps/whatsapp/conversations', b.accessToken)).json().data.length, 0);
  assert.equal((await call('GET', `/v1/apps/whatsapp/conversations/${convA[0].id}/messages`, b.accessToken)).statusCode, 404);
  assert.equal((await call('POST', `/v1/apps/whatsapp/conversations/${convA[0].id}/messages`, b.accessToken, { text: 'hostile' })).statusCode, 404);

  // token never leaves the vault
  const listed = JSON.stringify((await call('GET', '/v1/whatsapp/accounts', a.t.accessToken)).json());
  assert.ok(!listed.includes('EAAB'));
  const raw = (await admin.query('SELECT secret_enc FROM connections WHERE id=$1', [a.conn.connectionId])).rows[0].secret_enc as Buffer;
  assert.ok(!raw.includes(Buffer.from('EAAB')));

  // disconnect: inbound is ignored, credentials destroyed
  const acct = (await call('GET', '/v1/whatsapp/accounts', a.t.accessToken)).json().data[0];
  assert.equal((await call('DELETE', `/v1/whatsapp/accounts/${acct.id}`, a.t.accessToken)).statusCode, 204);
  const before = sender.sent.length;
  assert.deepEqual((await hook(payload(a.phoneNumberId, a.from, 'hi'))).json().results, ['ignored_unknown_number']);
  assert.equal(sender.sent.length, before);
  assert.equal((await admin.query('SELECT secret_enc FROM connections WHERE id=$1', [a.conn.connectionId])).rows[0].secret_enc, null);
});

test('INBOX access: salesperson sees only own customers\' conversations; accounts without comms permission are refused', { skip }, async () => {
  const s = await setup('wa12');
  const sp = await userWithRole(s.t.tenantId, 'salesperson', 'sp12');
  const acc = await userWithRole(s.t.tenantId, 'accounts', 'acc12');
  await s.say('hi');
  await s.say('hi', { from: '91' + digits(10) }); // unknown contact conversation
  assert.equal((await call('GET', '/v1/apps/whatsapp/conversations', s.t.accessToken)).json().data.length, 2);
  assert.equal((await call('GET', '/v1/apps/whatsapp/conversations', sp.token)).json().data.length, 0); // none assigned to this salesperson
  await call('PATCH', `/v1/customers/${s.cust.id}`, s.t.accessToken, { assignedUserId: sp.userId });
  const mine = (await call('GET', '/v1/apps/whatsapp/conversations', sp.token)).json().data;
  assert.deepEqual(mine.map((c: { customer_id: string }) => c.customer_id), [s.cust.id]);
  assert.equal((await call('POST', `/v1/apps/whatsapp/conversations/${mine[0].id}/messages`, sp.token, { text: 'Your order is ready' })).statusCode, 202);
  assert.match(sender.sent.at(-1)!.body, /order is ready/);
  assert.equal((await call('GET', '/v1/apps/whatsapp/conversations', acc.token)).statusCode, 403);
});

test('OLD ADDRESSES (P17): core\'s inbox routes answer 410 with the WhatsApp app address; Meta\'s webhook address is unchanged', { skip }, async () => {
  const s = await setup('wa-gone');
  const r = await call('GET', '/v1/conversations', s.t.accessToken);
  assert.deepEqual([r.statusCode, r.json().error.code], [410, 'moved_to_whatsapp_app']);
  assert.match(r.json().error.message, /\/v1\/apps\/whatsapp\/conversations/);
  assert.equal((await call('POST', `/v1/conversations/${randomUUID()}/messages`, s.t.accessToken, { text: 'x' })).statusCode, 410);
  assert.deepEqual((await s.say('hi')).res.results, ['handled']);                       // /webhooks/whatsapp still works
});

test('CATALOG ORDER + UTR IN CHAT: a cart from the WhatsApp catalog becomes an order at the customer\'s price; a UTR written in the chat waits on the UPI request', { skip }, async () => {
  const s = await setup('wacat', { basePrice: 100, taxRate: 5 }, { gstin: null });
  // the customer's own price (a special price) must be used, not the catalog's list price
  // a cart sent from the catalog (Meta's "order" message, signed like every webhook)
  const cartBody = { object: 'whatsapp_business_account', entry: [{ id: 'WABA', changes: [{ field: 'messages', value: {
    messaging_product: 'whatsapp', metadata: { display_phone_number: '15550001111', phone_number_id: s.phoneNumberId },
    contacts: [{ profile: { name: 'Test User' }, wa_id: s.from }],
    messages: [{ from: s.from, id: `wamid.cart.${randomUUID()}`, timestamp: '1', type: 'order',
      order: { catalog_id: '1234567890', text: 'please deliver', product_items: [{ product_retailer_id: s.prod.id, quantity: 3, item_price: 1, currency: 'INR' }, { product_retailer_id: 'not-ours', quantity: 1, item_price: 1, currency: 'INR' }] } }]
  } }] }] };
  const before = sender.sent.length;
  const r = await hook(cartBody);
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual(r.json().results, ['order_created']);
  const mine = (await orders(s.t)).filter((o) => o.customer_id === s.cust.id && o.source === 'whatsapp');
  assert.equal(mine.length, 1);
  const order = (await h.invCall('GET', `/orders/${mine[0]!.id}`, s.t.tenantId)).json();
  assert.equal(order.total, '315.00', JSON.stringify(order).slice(0, 300));     // 3 x 100 + 5% GST, priced by the server (the cart said 1 each)
  assert.match(sender.sent.slice(before).map((m) => m.body).join('\n'), /Order ORD-\d+ received[\s\S]*₹315\.00[\s\S]*could not be found/);
  assert.deepEqual((await hook(cartBody)).json().results, ['duplicate']);        // Meta re-delivers: still one order

  // UPI: the merchant's UPI ID, a request for the invoice; the customer writes the UTR in the chat
  await admin.query('UPDATE tenants SET gstin=$2 WHERE id=$1', [s.t.tenantId, '27ABCDE1234F1Z5']);
  const inv = (await h.invCall('POST', `/orders/${mine[0]!.id}/invoice`, s.t.tenantId, {})).json();
  assert.ok(inv.id, JSON.stringify(inv));
  await call('POST', '/v1/marketplace/apps/payments/subscribe', s.t.accessToken, { withDependencies: true });
  assert.equal((await call('PUT', '/v1/apps/payments/upi/settings', s.t.accessToken, { merchantName: 'Cat Shop', upiId: 'catshop@okicici', businessName: 'Cat Shop' })).statusCode, 200);
  const req = (await call('POST', '/v1/apps/payments/upi/generate', s.t.accessToken, { invoiceId: inv.id })).json().transaction;
  assert.ok(req?.id);
  const said = await s.say('UTR 412345678901');
  assert.match(said.replies.join('\n'), /received your UPI transaction ID for INV-\d+/);
  const t = (await call('GET', `/v1/apps/payments/upi/transactions/${req.id}`, s.t.accessToken)).json();
  assert.deepEqual([t.status, t.upi_txn_id], ['utr_submitted', '412345678901']);
  assert.notEqual((await h.invCall('GET', `/invoices/${inv.id}`, s.t.tenantId)).json().status, 'paid');   // only the merchant's approval pays it
});

test('TEMPLATES (P40): the subscriber\'s own account and token; starters in one click; Meta\'s signed webhook reaches the right workspace by WhatsApp account; a template with a real UPI payment link goes outside the 24-hour window', { skip }, async () => {
  const s = await setup('watpl', { basePrice: 100, taxRate: 5 }, { gstin: null });
  const other = await setup('watpl2');
  const waba = s.conn.waba_id as string, waba2 = other.conn.waba_id as string;
  // the list comes from the subscriber's own WhatsApp account (never another workspace's)
  let r = await call('GET', '/v1/apps/whatsapp/templates', s.t.accessToken);
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual([r.json().connected, r.json().data], [true, []]);
  assert.equal(templateCalls.at(-1)!.wabaId, waba);
  // starters, English + Hindi, in one click
  r = await call('POST', '/v1/apps/whatsapp/templates/starters', s.t.accessToken, { keys: ['invoice_payment_link'], languages: ['en', 'hi'] });
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual(r.json().results.map((x: { status: string }) => x.status), ['PENDING', 'PENDING']);
  const made = templateCalls.filter((c) => c.op === 'create' && c.wabaId === waba);
  assert.equal(made.length, 2);
  assert.match(made[0]!.components![0].example.body_text[0][4], /\/pay\/[A-Za-z0-9_-]{64}$/);   // the example is the subscriber's real payment page address
  const en = metaTemplates[waba]!.find((t) => t.language === 'en')!;
  // Meta approves: its signed webhook names the WhatsApp account; core forwards it to that workspace only
  en.status = 'APPROVED';
  const tplHook = (w: string, id: string, event: string) => hook({ object: 'whatsapp_business_account', entry: [{ id: w, time: 1, changes: [{ field: 'message_template_status_update',
    value: { event, message_template_id: Number(id), message_template_name: 'invoice_payment_link', message_template_language: 'en', reason: 'NONE' } }] }] });
  assert.equal((await tplHook(waba2, en.id, 'DISABLED')).statusCode, 200);   // another account: not this workspace's template
  assert.equal((await tplHook(waba, en.id, 'APPROVED')).statusCode, 200);
  const list = (await call('GET', '/v1/apps/whatsapp/templates', s.t.accessToken)).json().data as { id: string; status: string; language: string }[];
  assert.equal(list.find((t) => t.id === en.id)!.status, 'APPROVED');
  assert.deepEqual((await call('GET', '/v1/apps/whatsapp/templates', other.t.accessToken)).json().data, []);
  // an invoice and the merchant's UPI ID; the customer has never written (no 24-hour window): the template still goes
  const order = (await h.invCall('POST', '/orders', s.t.tenantId, { customerId: s.cust.id, lines: [{ productId: s.prod.id, qty: 2 }] })).json();
  assert.ok(order.id, JSON.stringify(order).slice(0, 300));
  await admin.query('UPDATE tenants SET gstin=$2 WHERE id=$1', [s.t.tenantId, '27ABCDE1234F1Z5']);
  const inv = (await h.invCall('POST', `/orders/${order.id}/invoice`, s.t.tenantId, {})).json();
  assert.ok(inv.id, JSON.stringify(inv).slice(0, 300));
  await call('POST', '/v1/marketplace/apps/payments/subscribe', s.t.accessToken, { withDependencies: true });
  assert.equal((await call('PUT', '/v1/apps/payments/upi/settings', s.t.accessToken, { merchantName: 'Tpl Shop', upiId: 'tplshop@okicici', businessName: 'Tpl Shop' })).statusCode, 200);
  r = await call('POST', `/v1/apps/whatsapp/templates/${en.id}/prepare`, s.t.accessToken, { customerId: s.cust.id, invoiceId: inv.id });
  assert.equal(r.statusCode, 200, r.body);
  const link = r.json().slots.find((x: { field: string }) => x.field === 'pay.link').value as string;
  assert.match(link, /\/pay\/[A-Za-z0-9_-]{64}$/);
  r = await call('POST', `/v1/apps/whatsapp/templates/${en.id}/send`, s.t.accessToken, { customerId: s.cust.id, invoiceId: inv.id });
  assert.equal(r.statusCode, 202, r.body);
  assert.equal(r.json().status, 'sent');
  const sentTpl = sender.templates.at(-1)!;
  assert.deepEqual([sentTpl.to, sentTpl.template.name, sentTpl.template.language], [s.from, 'invoice_payment_link', 'en']);
  assert.equal(sentTpl.template.components[0].parameters[4].text, link);
  // the payment page works: the UPI request the payments app made for this invoice (one, reused by prepare and send)
  const page = await app.inject({ method: 'GET', url: `/v1/pay/${link.split('/pay/')[1]}` });
  assert.equal(page.statusCode, 200, page.body);
  assert.equal(page.json().invoiceNo, inv.invoice_no);
  const txns = (await call('GET', '/v1/apps/payments/upi/transactions', s.t.accessToken)).json().data;
  assert.equal(txns.filter((x: { invoice_id: string; status: string }) => x.invoice_id === inv.id && x.status === 'pending').length, 1);
  // the chat shows what was sent
  const conv = (await call('GET', `/v1/apps/whatsapp/conversations/${r.json().conversationId}/messages`, s.t.accessToken)).json().data;
  assert.deepEqual([conv.at(-1).type, conv.at(-1).status], ['template', 'sent']);
  // a salesperson may not make templates, and sends only to own customers
  const sp = await userWithRole(s.t.tenantId, 'salesperson', `tplsp-${run}`);
  assert.equal((await call('POST', '/v1/apps/whatsapp/templates/starters', sp.token, { keys: ['order_confirmed'] })).statusCode, 403);
  assert.equal((await call('POST', `/v1/apps/whatsapp/templates/${en.id}/send`, sp.token, { customerId: s.cust.id })).statusCode, 404);
});
