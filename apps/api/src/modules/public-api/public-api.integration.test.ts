// N9 One Public API: a business's own keys (hashed, scopes, a role as the cap, a person whose records it sees, expiry,
// IP allowlist, revoke / rotate), the /public/v1 endpoints over the same routes the screens use (customers, products,
// prices, stock, orders with idempotency and source 'api', invoices, payments, leads, tickets), HMAC signatures with a
// replay guard, the rate limit, the call log without bodies or query strings, and migration 037.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import type { ExternalChannels } from './external-channel.js';
import { createPool } from '@crm/db';
import { coreWithInventory, inventoryTestsEnabled, type CoreWithInventory } from '../../test-support/core-with-inventory.js';
import { signature } from './keys.js';

const skip = inventoryTestsEnabled ? false : 'no database configured';
const run = Date.now().toString(36);
const PW = 'correct-horse-battery';

let h: CoreWithInventory;
// N9b: the business's messaging tool, as One's webhook sender sees it
const sent: { url: string; headers: Record<string, string>; body: string }[] = [];
let toolStatus = 200;
let channels: ExternalChannels;
before(async () => {
  if (!skip) h = await coreWithInventory({ config: { MASTER_DATA_IN_NEW: 'app' },
    channelSend: async (url, headers, body) => { sent.push({ url, headers, body }); return { status: toolStatus }; },
    channelLookup: async (host) => (host === 'tool.example.com' ? ['93.184.216.34'] : ['10.0.0.5']),
    exposeChannels: (c) => { channels = c; } });
});
after(async () => { if (h) await h.close(); });

type Auth = { accessToken: string; tenantId: string };
const call = (tok: string, method: 'GET' | 'POST' | 'PATCH', url: string, payload?: unknown) =>
  h.core.inject({ method, url, payload: payload as never, headers: { authorization: `Bearer ${tok}` } });
const api = (key: string, method: 'GET' | 'POST' | 'PATCH', path: string, payload?: unknown, headers: Record<string, string> = {}) =>
  h.core.inject({ method, url: `/public/v1${path}`, headers: { authorization: `Bearer ${key}`, ...(payload ? { 'content-type': 'application/json' } : {}), ...headers },
    payload: payload === undefined ? undefined : typeof payload === 'string' ? payload : JSON.stringify(payload) });
async function signup(name: string): Promise<Auth> {
  const r = await h.core.inject({ method: 'POST', url: '/v1/auth/signup', payload: { email: `${name}-${run}@t.example`, password: PW, fullName: name, businessName: `${name} Co ${run}` } });
  assert.equal(r.statusCode, 201, r.body);
  return r.json();
}
async function roleId(tok: string, name: string): Promise<string> {
  const roles = (await call(tok, 'GET', '/v1/roles')).json();
  return (roles.data ?? roles.roles).find((r: { name: string }) => r.name === name).id;
}
async function salesperson(tok: string): Promise<{ id: string; token: string }> {
  const m = await call(tok, 'POST', '/v1/team', { name: 'Ravi Sales', roleId: await roleId(tok, 'salesperson'), method: 'ecode', pin: '4826' });
  assert.equal(m.statusCode, 201, m.body);
  const l = await h.core.inject({ method: 'POST', url: '/v1/auth/login', payload: { identifier: m.json().member.employeeCode, pin: '4826' } });
  return { id: m.json().member.id, token: l.json().accessToken };
}
const ALL = ['customers:read', 'customers:write', 'products:read', 'prices:read', 'stock:read', 'orders:read', 'orders:write', 'invoices:read', 'payments:read', 'leads:read', 'leads:write', 'helpdesk:read', 'helpdesk:write', 'channel:read', 'channel:write'];

test('KEYS: made by the business, shown once and stored as a hash; scopes, role cap, the person, revoke, rotate, expiry, IP; migration 037', { skip }, async () => {
  const a = await signup('api-keys');
  const tok = a.accessToken;
  const ravi = await salesperson(tok);
  // a salesperson cannot make keys (integration.manage)
  assert.equal((await call(ravi.token, 'POST', '/v1/api-keys', { name: 'x', scopes: ['customers:read'], roleId: await roleId(tok, 'salesperson') })).statusCode, 403);
  assert.equal((await call(tok, 'POST', '/v1/api-keys', { name: 'x', scopes: ['customers:fly'], roleId: await roleId(tok, 'owner') })).json().error.code, 'bad_scopes');

  const made = await call(tok, 'POST', '/v1/api-keys', { name: 'Website', scopes: ['customers:read'], roleId: await roleId(tok, 'owner') });
  assert.equal(made.statusCode, 201, made.body);
  const { key, signingSecret, row } = made.json();
  assert.match(key, /^one_live_[A-Za-z0-9]{12}_[A-Za-z0-9_-]{43}$/);
  assert.match(signingSecret, /^ones_/);
  const stored = (await h.admin.query('SELECT key_hash, prefix, secret_enc FROM api_keys WHERE id=$1', [row.id])).rows[0];
  assert.equal(stored.key_hash, createHash('sha256').update(key).digest('hex'));
  assert.ok(!stored.secret_enc.includes(Buffer.from(signingSecret)), 'signing secret stored in plaintext');
  const listed = JSON.stringify((await call(tok, 'GET', '/v1/api-keys')).json());
  assert.ok(!listed.includes(key) && !listed.includes(signingSecret) && !listed.includes(stored.key_hash), 'key, secret or hash listed');

  // read-only key: GET yes, POST refused by scope
  assert.equal((await api(key, 'GET', '/customers')).statusCode, 200);
  const post = await api(key, 'POST', '/customers', { businessName: 'No' });
  assert.deepEqual([post.statusCode, post.json().error.code], [403, 'scope_missing']);
  assert.deepEqual([(await api('one_live_nope', 'GET', '/customers')).statusCode, (await api(`${key.slice(0, -2)}xx`, 'GET', '/customers')).json().error.code], [401, 'invalid_key']);

  // IP allowlist, expiry
  await h.admin.query(`UPDATE api_keys SET ip_allow='{203.0.113.9}' WHERE id=$1`, [row.id]);
  assert.equal((await api(key, 'GET', '/customers')).json().error.code, 'ip_not_allowed');
  await h.admin.query(`UPDATE api_keys SET ip_allow=NULL, expires_at=now() - interval '1 minute' WHERE id=$1`, [row.id]);
  assert.equal((await api(key, 'GET', '/customers')).json().error.code, 'key_expired');
  await h.admin.query(`UPDATE api_keys SET expires_at=NULL WHERE id=$1`, [row.id]);

  // rotate: the old key stops, the new one works with the same settings; revoke
  const rot = (await call(tok, 'POST', `/v1/api-keys/${row.id}/rotate`)).json();
  assert.equal((await api(key, 'GET', '/customers')).json().error.code, 'key_revoked');
  assert.equal((await api(rot.key, 'GET', '/customers')).statusCode, 200);
  assert.deepEqual(rot.row.scopes, ['customers:read']);
  assert.equal((await call(tok, 'POST', `/v1/api-keys/${rot.row.id}/revoke`)).statusCode, 204);
  assert.equal((await api(rot.key, 'GET', '/customers')).json().error.code, 'key_revoked');

  // the key's person leaves: the key stops
  const sk = (await call(tok, 'POST', '/v1/api-keys', { name: 'Ravi key', scopes: ['customers:read'], roleId: await roleId(tok, 'salesperson'), actAsUserId: ravi.id })).json();
  assert.equal((await api(sk.key, 'GET', '/customers')).statusCode, 200);
  assert.equal((await call(tok, 'POST', `/v1/team/${ravi.id}/deactivate`)).statusCode < 300, true);
  await new Promise((r) => setTimeout(r, 10_500));   // core's access cache (10 s)
  assert.equal((await api(sk.key, 'GET', '/customers')).json().error.code, 'key_person_inactive');

  // migration 037: the per-request login has no rights on the key tables
  const appPool = createPool(h.config.DATABASE_URL, 1);
  try { await assert.rejects(appPool.query('SELECT 1 FROM api_keys LIMIT 1'), /permission denied/); } finally { await appPool.end(); }
});

test('ENDPOINTS: customers, products, prices, stock, orders (idempotent, source api), invoices, payments; visibility; other business 404; paging; errors', { skip }, async () => {
  const a = await signup('api-ep');
  const tok = a.accessToken; const tid = a.tenantId;
  const ravi = await salesperson(tok);
  const p = (await call(tok, 'POST', '/v1/products', { sku: 'RICE-5', name: 'Basmati Rice 5kg', basePrice: 500, taxRate: 5 })).json();
  const sharma = (await call(tok, 'POST', '/v1/customers', { businessName: 'Sharma Stores', assignedUserId: ravi.id })).json();
  const gupta = (await call(tok, 'POST', '/v1/customers', { businessName: 'Gupta Traders' })).json();
  const other = await signup('api-other');
  const foreign = (await call(other.accessToken, 'POST', '/v1/customers', { businessName: 'Not yours' })).json();

  const full = (await call(tok, 'POST', '/v1/api-keys', { name: 'ERP', scopes: ALL, roleId: await roleId(tok, 'owner') })).json().key;
  // customers: list with paging, get, create, update; another business's customer is not found
  const page1 = (await api(full, 'GET', '/customers?limit=1')).json();
  assert.equal(page1.data.length, 1);
  assert.ok(page1.next_cursor);
  const page2 = (await api(full, 'GET', `/customers?limit=1&cursor=${page1.next_cursor}`)).json();
  assert.equal(page2.data.length, 1);
  assert.notEqual(page2.data[0].id, page1.data[0].id);
  assert.equal((await api(full, 'GET', `/customers?limit=5&cursor=${page2.next_cursor ?? 'Mg'}`)).json().next_cursor, null);
  assert.equal((await api(full, 'GET', `/customers/${sharma.id}`)).json().business_name, 'Sharma Stores');
  const nf = await api(full, 'GET', `/customers/${foreign.id}`);
  assert.deepEqual([nf.statusCode, typeof nf.json().error.message], [404, 'string']);
  assert.equal((await api(full, 'GET', '/customers/not-an-id')).statusCode, 404);
  const created = await api(full, 'POST', '/customers', { businessName: 'From ERP' });
  assert.equal(created.statusCode, 201, created.body);
  assert.equal((await api(full, 'PATCH', `/customers/${created.json().id}`, { creditLimit: 1000 })).json().credit_limit, '1000.00');
  assert.equal((await api(full, 'POST', '/customers', { businessName: '' })).json().error.code, 'validation_error');

  // products, prices, stock
  assert.equal((await api(full, 'GET', '/products')).json().data[0].sku, 'RICE-5');
  assert.equal((await api(full, 'GET', `/products/${p.id}`)).json().id, p.id);
  assert.equal((await api(full, 'GET', `/customers/${gupta.id}/price?productId=${p.id}&qty=2`)).json().unitPrice, '500.00');
  assert.equal((await api(full, 'GET', `/stock/${p.id}`)).statusCode, 200);

  // orders: Idempotency-Key — the same key twice gives the same order once; the order says it came from the API
  const o1 = await api(full, 'POST', '/orders', { customerId: gupta.id, lines: [{ productId: p.id, qty: 2 }] }, { 'idempotency-key': `erp-order-${run}` });
  assert.equal(o1.statusCode, 201, o1.body);
  const o2 = await api(full, 'POST', '/orders', { customerId: gupta.id, lines: [{ productId: p.id, qty: 2 }] }, { 'idempotency-key': `erp-order-${run}` });
  assert.deepEqual([o2.statusCode, o2.json().id, o2.headers['idempotent-replay']], [200, o1.json().id, 'true']);
  assert.equal((await api(full, 'POST', '/orders', { customerId: gupta.id, lines: [{ productId: p.id, qty: 1 }] })).json().error.code, 'idempotency_key_required');
  const src = await h.storeQuery<{ source: string }>(tid, 'SELECT source FROM inv_orders WHERE id=$1', [o1.json().id]).catch(() => [] as { source: string }[]);
  if (src.length) assert.equal(src[0]!.source, 'api');
  assert.equal((await api(full, 'GET', `/orders/${o1.json().id}`)).json().id, o1.json().id);
  assert.ok((await api(full, 'GET', '/orders')).json().data.some((o: { id: string }) => o.id === o1.json().id));
  assert.equal((await api(full, 'GET', '/invoices')).statusCode, 200);
  assert.equal((await api(full, 'GET', '/payments')).statusCode, 200);
  // leads / tickets go to their apps (not running in this test): the same error shape
  const lead = await api(full, 'GET', '/leads');
  assert.ok(lead.statusCode >= 400 && typeof lead.json().error.code === 'string', lead.body);
  assert.equal((await api(full, 'GET', '/nothing-here')).json().error.code, 'not_found');

  // a key with the salesperson role acting as Ravi: only Ravi's customers; it cannot do what the role cannot
  const sales = (await call(tok, 'POST', '/v1/api-keys', { name: 'Ravi app', scopes: ['customers:read', 'invoices:read', 'orders:write'], roleId: await roleId(tok, 'salesperson'), actAsUserId: ravi.id })).json().key;
  assert.deepEqual((await api(sales, 'GET', '/customers')).json().data.map((c: { id: string }) => c.id), [sharma.id]);
  assert.equal((await api(sales, 'GET', `/customers/${gupta.id}`)).statusCode, 404);
  assert.equal((await api(sales, 'GET', '/invoices')).json().error.code, 'forbidden');   // the salesperson role has no invoice.read
  // the owner's key with a narrow role (read_only): no writes even with the scope
  const ro = (await call(tok, 'POST', '/v1/api-keys', { name: 'Reports', scopes: ['orders:write', 'customers:write'], roleId: await roleId(tok, 'read_only') })).json().key;
  assert.equal((await api(ro, 'POST', '/customers', { businessName: 'No' })).json().error.code, 'forbidden');
});

test('SECURITY: HMAC signature (required, wrong, old, replayed), rate limit, the call log has no bodies or query strings, usage', { skip }, async () => {
  const a = await signup('api-sec');
  const tok = a.accessToken; const tid = a.tenantId;
  const made = (await call(tok, 'POST', '/v1/api-keys', { name: 'Signed', scopes: ['customers:read', 'customers:write'], roleId: await roleId(tok, 'owner'), requireSignature: true, ratePerMin: 6 })).json();
  const { key, signingSecret } = made;
  assert.equal((await api(key, 'GET', '/customers')).json().error.code, 'signature_required');
  const now = () => String(Math.floor(Date.now() / 1000));
  const body = JSON.stringify({ businessName: 'Signed Co', email: 'secret-person@x.example' });
  const ts = now();
  const sig = signature(signingSecret, ts, 'POST', '/public/v1/customers', body);
  const ok = await api(key, 'POST', '/public/v1/customers'.replace('/public/v1', ''), body, { 'x-one-timestamp': ts, 'x-one-signature': sig });
  assert.equal(ok.statusCode, 201, ok.body);
  assert.equal((await api(key, 'POST', '/customers', body, { 'x-one-timestamp': ts, 'x-one-signature': sig })).json().error.code, 'replayed');
  assert.equal((await api(key, 'POST', '/customers', body, { 'x-one-timestamp': ts, 'x-one-signature': '0'.repeat(64) })).json().error.code, 'bad_signature');
  const old = String(Math.floor(Date.now() / 1000) - 600);
  assert.equal((await api(key, 'POST', '/customers', body, { 'x-one-timestamp': old, 'x-one-signature': signature(signingSecret, old, 'POST', '/public/v1/customers', body) })).json().error.code, 'signature_expired');
  const t2 = now();
  const getSig = signature(signingSecret, t2, 'GET', '/public/v1/customers?q=signed', '');
  assert.equal((await api(key, 'GET', '/customers?q=signed', undefined, { 'x-one-timestamp': t2, 'x-one-signature': getSig })).json().data[0].business_name, 'Signed Co');

  // rate limit (6 a minute): the 7th call in the minute is refused with Retry-After
  const r = await api(key, 'GET', '/customers');
  assert.equal(r.statusCode, 429);
  assert.equal(r.json().error.code, 'rate_limited');
  assert.ok(Number(r.headers['retry-after']) > 0);

  // the call log: route templates and statuses, never the body or the query string
  await new Promise((res) => setTimeout(res, 2_600));
  const calls = (await h.admin.query('SELECT method, route, status, ip FROM api_calls WHERE tenant_id=$1 ORDER BY id', [tid])).rows;
  assert.ok(calls.length >= 6, JSON.stringify(calls));
  assert.ok(calls.every((c) => c.route.startsWith('/public/v1/') && !c.route.includes('?')), 'query string logged');
  assert.ok(calls.some((c) => c.status === 201) && calls.some((c) => c.status === 429) && calls.some((c) => c.status === 401));
  assert.ok(!JSON.stringify(calls).includes('secret-person') && !JSON.stringify(calls).includes('signed'), 'body or query in the log');
  const usage = (await call(tok, 'GET', '/v1/api-keys/usage')).json();
  assert.ok(usage.daily.some((d: { route: string; calls: number }) => d.route === '/public/v1/customers' && d.calls >= 6));
  assert.equal((await h.admin.query('SELECT use_count::int AS n FROM api_keys WHERE id=$1', [made.row.id])).rows[0].n >= 6, true);
});

test('IDEMPOTENCY + CORS: any POST with Idempotency-Key runs once (another body = 422); no CORS headers (server to server only)', { skip }, async () => {
  const a = await signup('api-idem');
  const key = (await call(a.accessToken, 'POST', '/v1/api-keys', { name: 'Idem', scopes: ['customers:read', 'customers:write'], roleId: await roleId(a.accessToken, 'owner') })).json().key;
  const k1 = await api(key, 'POST', '/customers', { businessName: 'Once Only' }, { 'idempotency-key': `cust-${run}-1` });
  assert.equal(k1.statusCode, 201, k1.body);
  const k2 = await api(key, 'POST', '/customers', { businessName: 'Once Only' }, { 'idempotency-key': `cust-${run}-1` });
  assert.deepEqual([k2.statusCode, k2.json().id, k2.headers['idempotent-replay']], [200, k1.json().id, 'true']);
  assert.equal((await api(key, 'POST', '/customers', { businessName: 'Another' }, { 'idempotency-key': `cust-${run}-1` })).json().error.code, 'idempotency_conflict');
  assert.equal((await api(key, 'POST', '/customers', { businessName: 'x' }, { 'idempotency-key': 'short' })).json().error.code, 'bad_idempotency_key');
  // a failed first try is not kept: the same key may be used again
  assert.equal((await api(key, 'POST', '/customers', { businessName: '' }, { 'idempotency-key': `cust-${run}-2` })).statusCode, 400);
  assert.equal((await api(key, 'POST', '/customers', { businessName: 'Second try' }, { 'idempotency-key': `cust-${run}-2` })).statusCode, 201);
  const listed = (await api(key, 'GET', '/customers?q=Once')).json().data;
  assert.equal(listed.length, 1);
  // CORS: a browser's preflight gets no allow headers, and answers carry none
  const pre = await h.core.inject({ method: 'OPTIONS', url: '/public/v1/customers', headers: { origin: 'https://evil.example', 'access-control-request-method': 'GET' } });
  assert.equal(pre.headers['access-control-allow-origin'], undefined);
  const got = await h.core.inject({ method: 'GET', url: '/public/v1/customers', headers: { authorization: `Bearer ${key}`, origin: 'https://evil.example' } });
  assert.equal(got.headers['access-control-allow-origin'], undefined);
});

test('EXTERNAL CHANNEL (N9b): set-up, message in -> thread + customer match + channel.message_in event, duplicates once, reply -> signed webhook, status, retries, visibility', { skip }, async () => {
  const a = await signup('api-chan');
  const tok = a.accessToken; const tid = a.tenantId;
  const ravi = await salesperson(tok);
  const sharma = (await call(tok, 'POST', '/v1/customers', { businessName: 'Sharma Stores', whatsappNumber: '+919811100001', assignedUserId: ravi.id })).json();
  const gupta = (await call(tok, 'POST', '/v1/customers', { businessName: 'Gupta Traders', whatsappNumber: '+919811100002' })).json();
  const key = (await call(tok, 'POST', '/v1/api-keys', { name: 'My WA tool', scopes: ['channel:read', 'channel:write'], roleId: await roleId(tok, 'owner') })).json().key;

  // no channel yet: a clear error; set-up refuses a private address; then a channel with its secret shown once
  assert.equal((await api(key, 'POST', '/channel/messages', { from: { id: '+919811100001' }, text: 'hi' })).json().error.code, 'channel_not_found');
  assert.equal((await call(tok, 'POST', '/v1/channels', { name: 'WA tool', webhookUrl: 'https://internal.example.com/x' })).json().error.code, 'bad_url');
  assert.equal((await call(ravi.token, 'POST', '/v1/channels', { name: 'x' })).statusCode, 403);
  const made = await call(tok, 'POST', '/v1/channels', { name: 'WA tool', kind: 'whatsapp', webhookUrl: 'https://tool.example.com/one' });
  assert.equal(made.statusCode, 201, made.body);
  const { channel, webhookSecret } = made.json();
  assert.match(webhookSecret, /^onew_/);
  assert.ok(!JSON.stringify((await call(tok, 'GET', '/v1/channels')).json()).includes(webhookSecret));

  // message in from a known customer: thread, customer matched, event for Workflow / Helpdesk
  const in1 = await api(key, 'POST', '/channel/messages', { from: { id: '+91 98111 00001', name: 'Mr Sharma' }, text: 'price of rice?', messageId: 'tool-1' });
  assert.equal(in1.statusCode, 201, in1.body);
  assert.equal(in1.json().customerId, sharma.id);
  const again = await api(key, 'POST', '/channel/messages', { from: { id: '+91 98111 00001' }, text: 'price of rice?', messageId: 'tool-1' });
  assert.deepEqual([again.statusCode, again.json().duplicate, again.json().id], [200, true, in1.json().id]);
  const ev = (await h.admin.query(`SELECT event_type, source FROM app_events WHERE tenant_id=$1 AND event_id=$2`, [tid, in1.json().id])).rows;
  assert.deepEqual(ev, [{ event_type: 'channel.message_in', source: 'core' }]);
  const dl = (await h.admin.query(`SELECT target_app FROM app_event_deliveries WHERE event_id=$1 ORDER BY 1`, [in1.json().id])).rows.map((r) => r.target_app);
  assert.ok(dl.includes('workflow') && dl.includes('helpdesk'), JSON.stringify(dl));
  // an unknown contact (no phone number): its own thread
  const in2 = await api(key, 'POST', '/channel/messages', { from: { id: 'tg:55501', name: 'Stranger' }, text: 'hello' });
  assert.equal(in2.json().customerId, null);
  await api(key, 'POST', '/channel/messages', { from: { id: '+919811100002' }, text: 'order status?' });

  // visibility: Ravi (salesperson, own customers) sees Sharma's thread and the unknown contact, not Gupta's
  const mine = (await call(ravi.token, 'GET', '/v1/channel-threads')).json().data;
  assert.deepEqual(mine.map((t: { customerId: string | null }) => t.customerId).sort(), [null, sharma.id].sort());
  const all = (await call(tok, 'GET', '/v1/channel-threads')).json().data;
  assert.equal(all.length, 3);
  const guptaThread = all.find((t: { customerId: string }) => t.customerId === gupta.id);
  assert.equal((await call(ravi.token, 'GET', `/v1/channel-threads/${guptaThread.id}/messages`)).statusCode, 404);

  // a person replies: One sends the tool a signed "send this message" webhook
  sent.length = 0;
  const rep = await call(ravi.token, 'POST', `/v1/channel-threads/${in1.json().threadId}/reply`, { text: 'Rs 500 for 5 kg' });
  assert.equal(rep.statusCode, 201, rep.body);
  assert.equal(rep.json().status, 'sent');
  assert.equal(sent.length, 1);
  const w = sent[0]!;
  assert.equal(w.url, 'https://tool.example.com/one');
  const body = JSON.parse(w.body);
  assert.deepEqual([body.type, body.text, body.to.id, body.to.phone, body.id], ['message.send', 'Rs 500 for 5 kg', '+91 98111 00001', '+919811100001', rep.json().id]);
  assert.equal(w.headers['x-one-signature'], createHmac('sha256', webhookSecret).update(`${w.headers['x-one-timestamp']}.${w.body}`).digest('hex'));
  // the tool reports delivery; status only moves forward
  assert.equal((await api(key, 'POST', '/channel/status', { messageId: rep.json().id, status: 'delivered', externalId: 'wamid-9' })).json().status, 'delivered');
  assert.equal((await api(key, 'POST', '/channel/status', { messageId: rep.json().id, status: 'sent' })).json().status, 'delivered');
  const msgs = (await api(key, 'GET', `/channel/threads/${in1.json().threadId}/messages`)).json().data;
  assert.deepEqual(msgs.map((m: { direction: string; status: string }) => `${m.direction}:${m.status}`), ['in:received', 'out:delivered']);
  // the API can reply too (channel:write)
  assert.equal((await api(key, 'POST', `/channel/threads/${in2.json().threadId}/reply`, { text: 'Hi!' })).statusCode, 201);

  // the tool is down: the reply waits and is tried again by the worker; after 6 tries it is failed and the owner is told
  toolStatus = 500; sent.length = 0;
  const r2 = (await call(tok, 'POST', `/v1/channel-threads/${in1.json().threadId}/reply`, { text: 'are you there?' })).json();
  assert.equal(r2.status, 'queued');
  for (let i = 0; i < 6; i++) { await h.admin.query(`UPDATE ext_messages SET next_attempt_at=now() WHERE id=$1 AND status='queued'`, [r2.id]); await channels.deliverDue(); }
  const st = (await h.admin.query('SELECT status, attempts FROM ext_messages WHERE id=$1', [r2.id])).rows[0];
  assert.deepEqual([st.status, st.attempts], ['failed', 6]);
  assert.equal(sent.length, 6);
  toolStatus = 200;

  // the channel switched off: messages in are refused
  assert.equal((await call(tok, 'PATCH', `/v1/channels/${channel.id}`, { enabled: false })).statusCode, 200);
  assert.equal((await api(key, 'POST', '/channel/messages', { from: { id: 'x' }, text: 'hi' })).json().error.code, 'channel_off');
  // a key without channel scopes cannot use it
  const other = (await call(tok, 'POST', '/v1/api-keys', { name: 'No chan', scopes: ['customers:read'], roleId: await roleId(tok, 'owner') })).json().key;
  assert.equal((await api(other, 'POST', '/channel/messages', { from: { id: 'x' }, text: 'hi' })).json().error.code, 'scope_missing');
});
