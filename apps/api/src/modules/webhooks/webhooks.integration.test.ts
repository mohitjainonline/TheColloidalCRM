// Integration tests: webhook endpoints, event fan-out, signed delivery with retries, tenant isolation, integrations catalog.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { createPool, withTenant, type Pool } from '@crm/db';
import { SecretVault, loadConfig } from '@crm/shared';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../app.js';
import type { EventBus } from '../bus/bus.js';
import { hashPassword } from '../identity/password.js';
import { MAX_ATTEMPTS, deliverDue, enqueueEvent } from './delivery.js';
import type { Send } from './safety.js';

const enabled = !!process.env.DATABASE_URL && !!process.env.DATABASE_ADMIN_URL;
const skip = enabled ? false : 'no database configured';
const run = Date.now().toString(36);
const PW = 'correct-horse-battery';

let bus: EventBus;
let app: FastifyInstance; let admin: Pool; let tpool: Pool; let vault: SecretVault;
before(async () => {
  if (!enabled) return;
  const config = loadConfig();
  vault = new SecretVault(config.MASTER_KEY);
  admin = createPool(config.DATABASE_ADMIN_URL!, 4);
  tpool = createPool(config.DATABASE_URL, 4);
  const lookup = async (h: string) => (h.startsWith('evil') ? ['10.0.0.7'] : ['93.184.216.34']);
  app = await buildApp({ config, pool: createPool(config.DATABASE_URL, 8), adminPool: admin, otpSender: { async send() {} }, webhookLookup: lookup, exposeBus: (b) => { bus = b; } });
});
after(async () => { if (app) await app.close(); if (admin) await admin.end(); if (tpool) await tpool.end(); });

type Auth = { accessToken: string; tenantId: string };
const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, tok: string, payload?: unknown) =>
  app.inject({ method, url, payload: payload as object, headers: { authorization: `Bearer ${tok}` } });
async function newTenant(name: string): Promise<Auth> {
  const r = await app.inject({ method: 'POST', url: '/v1/auth/signup', payload: { email: `${name}-${run}@t.example`, password: PW, fullName: name, businessName: `${name} Co ${run}` } });
  assert.equal(r.statusCode, 201, r.body);
  return r.json();
}
async function salesperson(tenantId: string, name: string) {
  const email = `${name}-${run}@t.example`;
  const u = (await admin.query('INSERT INTO users (email, password_hash, full_name) VALUES ($1,$2,$3) RETURNING id', [email, await hashPassword(PW), name])).rows[0];
  await admin.query('INSERT INTO memberships (tenant_id, user_id, role_id) VALUES ($1,$2,(SELECT id FROM roles WHERE tenant_id=$1 AND name=\'salesperson\'))', [tenantId, u.id]);
  return (await app.inject({ method: 'POST', url: '/v1/auth/login', payload: { email, password: PW } })).json().accessToken as string;
}
const mkEndpoint = async (t: Auth, body: object = {}) => {
  const r = await call('POST', '/v1/webhooks/endpoints', t.accessToken, { url: 'https://hooks.example.com/crm', ...body });
  assert.equal(r.statusCode, 201, r.body);
  return r.json() as { id: string; secret: string; events: string[] };
};
const due = (endpointId: string) => admin.query(`UPDATE webhook_deliveries SET next_attempt_at = now() - interval '1 second' WHERE endpoint_id=$1 AND status='pending'`, [endpointId]);
const rowsOf = async (endpointId: string) => (await admin.query('SELECT * FROM webhook_deliveries WHERE endpoint_id=$1 ORDER BY created_at', [endpointId])).rows;
const emit = (t: Auth, type: string, entityId: string | null = randomUUID(), id = randomUUID()) =>
  withTenant(tpool, t.tenantId, (c) => enqueueEvent(c, t.tenantId, { id, type, entityId, payload: { total: '118.00' } }));

test('ENDPOINTS: URL safety, one-time secret (encrypted at rest), permissions, limits', { skip }, async () => {
  const t = await newTenant('wh1');
  const ep = await mkEndpoint(t, { description: 'Zapier', events: ['order.created', 'payment.received'] });
  assert.match(ep.secret, /^whsec_[0-9a-f]{48}$/);
  assert.ok(!(await call('GET', '/v1/webhooks/endpoints', t.accessToken)).body.includes(ep.secret)); // never shown again
  const raw = (await admin.query('SELECT secret_enc FROM webhook_endpoints WHERE id=$1', [ep.id])).rows[0].secret_enc as Buffer;
  assert.ok(!raw.includes(Buffer.from(ep.secret)));

  for (const url of ['http://hooks.example.com/x', 'https://localhost/x', 'https://127.0.0.1/x', 'https://169.254.169.254/latest/meta-data', 'https://evil.example.com/x', 'https://u:p@hooks.example.com/x', 'nope'])
    assert.equal((await call('POST', '/v1/webhooks/endpoints', t.accessToken, { url })).statusCode, 400, url);
  assert.equal((await call('POST', '/v1/webhooks/endpoints', t.accessToken, { url: 'https://hooks.example.com/x', events: ['not.an.event'] })).statusCode, 400);
  assert.equal((await call('PATCH', `/v1/webhooks/endpoints/${ep.id}`, t.accessToken, { url: 'https://evil.example.com/x' })).statusCode, 400); // also on update

  const sp = await salesperson(t.tenantId, 'sp-wh1');
  assert.equal((await call('GET', '/v1/webhooks/endpoints', sp)).statusCode, 403);
  assert.equal((await call('POST', '/v1/webhooks/endpoints', sp, { url: 'https://hooks.example.com/x' })).statusCode, 403);

  for (let i = 0; i < 9; i++) await mkEndpoint(t);
  assert.equal((await call('POST', '/v1/webhooks/endpoints', t.accessToken, { url: 'https://hooks.example.com/eleven' })).statusCode, 400); // max 10
  assert.ok((await admin.query(`SELECT 1 FROM audit_log WHERE tenant_id=$1 AND action='webhook.create'`, [t.tenantId])).rowCount);
});

test('FAN-OUT: only active endpoints subscribed to the event get a delivery, once per event; tenants are isolated', { skip }, async () => {
  const t = await newTenant('wh2'); const other = await newTenant('wh2b');
  const all = await mkEndpoint(t); // '*'
  const orders = await mkEndpoint(t, { events: ['order.created'] });
  const paid = await mkEndpoint(t, { events: ['payment.received'] });
  const off = await mkEndpoint(t); await call('PATCH', `/v1/webhooks/endpoints/${off.id}`, t.accessToken, { active: false });
  const theirs = await mkEndpoint(other);

  const evId = randomUUID();
  assert.equal(await emit(t, 'order.created', randomUUID(), evId), 2);
  assert.equal(await emit(t, 'order.created', randomUUID(), evId), 2); // reprocessing the same event adds nothing
  assert.deepEqual([(await rowsOf(all.id)).length, (await rowsOf(orders.id)).length, (await rowsOf(paid.id)).length, (await rowsOf(off.id)).length, (await rowsOf(theirs.id)).length], [1, 1, 0, 0, 0]);
  const env = (await rowsOf(all.id))[0].payload;
  assert.deepEqual([env.id, env.type, env.data.total], [evId, 'order.created', '118.00']);

  // tenant isolation on the management API
  assert.equal((await call('PATCH', `/v1/webhooks/endpoints/${theirs.id}`, t.accessToken, { active: false })).statusCode, 404);
  assert.equal((await call('DELETE', `/v1/webhooks/endpoints/${theirs.id}`, t.accessToken)).statusCode, 404);
  assert.equal((await call('POST', `/v1/webhooks/endpoints/${theirs.id}/test`, t.accessToken)).statusCode, 404);
  assert.equal((await call('GET', `/v1/webhooks/endpoints/${all.id}/deliveries`, other.accessToken)).json().data.length, 0);
});

test('DELIVERY: signed request is delivered; secret rotation; test ping', { skip }, async () => {
  const t = await newTenant('wh3');
  const ep = await mkEndpoint(t);
  await emit(t, 'invoice.created');
  const seen: { url: string; headers: Record<string, string>; body: string }[] = [];
  const send: Send = async (url, headers, body) => { seen.push({ url, headers, body }); return { status: 204 }; };
  assert.deepEqual(await deliverDue({ adminPool: admin, vault, endpointId: ep.id, send }), { delivered: 1, failed: 0 });
  const s = seen[0]!;
  assert.equal(s.url, 'https://hooks.example.com/crm');
  const m = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(s.headers['x-crm-signature']!)!;
  assert.ok(m, 'signature format');
  assert.equal(m[2], createHmac('sha256', ep.secret).update(`${m[1]}.${s.body}`).digest('hex')); // receiver can verify with the secret it was shown
  assert.ok(Math.abs(Number(m[1]) - Date.now() / 1000) < 60);
  assert.equal(s.headers['x-crm-event'], 'invoice.created');
  assert.equal(JSON.parse(s.body).type, 'invoice.created');
  assert.deepEqual([(await rowsOf(ep.id))[0].status, (await rowsOf(ep.id))[0].response_status], ['delivered', 204]);
  assert.equal((await deliverDue({ adminPool: admin, vault, endpointId: ep.id, send })).delivered, 0); // nothing delivered twice

  // test ping through the API
  const ping = await call('POST', `/v1/webhooks/endpoints/${ep.id}/test`, t.accessToken);
  assert.equal(ping.statusCode, 202);
  await deliverDue({ adminPool: admin, vault, endpointId: ep.id, send });
  const log = (await call('GET', `/v1/webhooks/endpoints/${ep.id}/deliveries`, t.accessToken)).json().data;
  assert.deepEqual(log.map((x: { event_type: string; status: string }) => [x.event_type, x.status]).sort(), [['invoice.created', 'delivered'], ['ping', 'delivered']]);

  // rotation: new secret is shown once; the old one no longer verifies
  const rot = (await call('POST', `/v1/webhooks/endpoints/${ep.id}/rotate-secret`, t.accessToken)).json();
  assert.notEqual(rot.secret, ep.secret);
  seen.length = 0;
  await emit(t, 'payment.received'); await deliverDue({ adminPool: admin, vault, endpointId: ep.id, send });
  const m2 = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(seen[0]!.headers['x-crm-signature']!)!;
  assert.equal(m2[2], createHmac('sha256', rot.secret).update(`${m2[1]}.${seen[0]!.body}`).digest('hex'));
  assert.notEqual(m2[2], createHmac('sha256', ep.secret).update(`${m2[1]}.${seen[0]!.body}`).digest('hex'));
});

test('RETRIES: backoff, give up after the last attempt, safe error text, auto-disable of a dead endpoint', { skip }, async () => {
  const t = await newTenant('wh4');
  const ep = await mkEndpoint(t);
  await emit(t, 'order.created');
  const fail500: Send = async () => ({ status: 500 });
  assert.deepEqual(await deliverDue({ adminPool: admin, vault, endpointId: ep.id, send: fail500 }), { delivered: 0, failed: 1 });
  let r = (await rowsOf(ep.id))[0];
  assert.deepEqual([r.status, r.attempts, r.error, r.response_status], ['pending', 1, 'HTTP 500', 500]);
  assert.ok(new Date(r.next_attempt_at).getTime() > Date.now() + 30_000); // backed off, not retried immediately
  assert.equal((await deliverDue({ adminPool: admin, vault, endpointId: ep.id, send: fail500 })).failed, 0); // not due yet

  for (let i = 2; i <= MAX_ATTEMPTS; i++) { await due(ep.id); await deliverDue({ adminPool: admin, vault, endpointId: ep.id, send: fail500 }); }
  r = (await rowsOf(ep.id))[0];
  assert.deepEqual([r.status, r.attempts], ['failed', MAX_ATTEMPTS]);
  await due(ep.id); assert.equal((await deliverDue({ adminPool: admin, vault, endpointId: ep.id, send: fail500 })).failed, 0); // gave up for good

  // errors never echo what the network layer said (it could contain internal addresses or secrets)
  const e2 = await mkEndpoint(t); await emit(t, 'invoice.created');
  await deliverDue({ adminPool: admin, vault, endpointId: e2.id, send: async () => { throw new Error('connect ECONNREFUSED 10.1.2.3:443 token=sekret'); } });
  const r2 = (await rowsOf(e2.id)).find((x) => x.event_type === 'invoice.created')!;
  assert.equal(r2.error, 'connection failed');
  await due(e2.id); await deliverDue({ adminPool: admin, vault, endpointId: e2.id, send: async () => { throw new Error('blocked address'); } });
  assert.equal((await rowsOf(e2.id)).find((x) => x.event_type === 'invoice.created')!.error, 'blocked address');

  // a dead endpoint switches itself off after too many consecutive failures; re-enabling resets the counter
  const e3 = await mkEndpoint(t);
  await admin.query('UPDATE webhook_endpoints SET consecutive_failures=29 WHERE id=$1', [e3.id]);
  await emit(t, 'payment.received');
  await deliverDue({ adminPool: admin, vault, endpointId: e3.id, send: fail500 });
  assert.deepEqual((await admin.query('SELECT active, consecutive_failures FROM webhook_endpoints WHERE id=$1', [e3.id])).rows[0], { active: false, consecutive_failures: 30 });
  const back = await call('PATCH', `/v1/webhooks/endpoints/${e3.id}`, t.accessToken, { active: true });
  assert.deepEqual([back.json().active, back.json().consecutive_failures], [true, 0]);

  // deleting an endpoint with pending deliveries removes them; a disabled endpoint's pending rows fail without sending
  const e4 = await mkEndpoint(t); await emit(t, 'order.created');
  await call('PATCH', `/v1/webhooks/endpoints/${e4.id}`, t.accessToken, { active: false });
  let sent = 0;
  await due(e4.id); await deliverDue({ adminPool: admin, vault, endpointId: e4.id, send: async () => { sent++; return { status: 200 }; } });
  assert.equal((await rowsOf(e4.id))[0].status, 'failed');
  assert.equal(sent, 0);
  assert.equal((await call('DELETE', `/v1/webhooks/endpoints/${e4.id}`, t.accessToken)).statusCode, 204);
  assert.equal((await rowsOf(e4.id)).length, 0);
});

test('CATALOG: lists what exists, what is planned, and live connection counts; admin only', { skip }, async () => {
  const t = await newTenant('wh5');
  let cat = (await call('GET', '/v1/integrations/catalog', t.accessToken)).json().data as { id: string; status: string; connected: number }[];
  const by = (id: string) => cat.find((x) => x.id === id)!;
  assert.deepEqual(['ai', 'whatsapp', 'razorpay', 'webhooks'].map((id) => [by(id).status, by(id).connected]), [['available', 0], ['available', 0], ['available', 0], ['available', 0]]);
  assert.equal(by('zoho_crm').status, 'planned');
  assert.ok(cat.some((x) => x.id === 'google_sheets' && x.status === 'planned'));

  await call('POST', '/v1/connections', t.accessToken, { kind: 'ai', provider: 'openai', secrets: { apiKey: 'sk-test-1234567890' }, config: { model: 'm-1' } });
  await mkEndpoint(t);
  cat = (await call('GET', '/v1/integrations/catalog', t.accessToken)).json().data;
  assert.deepEqual([by('ai').connected, by('webhooks').connected], [1, 1]);
  assert.equal((await call('GET', '/v1/integrations/catalog', await salesperson(t.tenantId, 'sp-wh5'))).statusCode, 403);
});

test('APP EVENTS: an order or payment from the Inventory app reaches the workspace webhooks once; internal and core events do not go twice', { skip }, async () => {
  const t = await newTenant('wh-app');
  const ep = await mkEndpoint(t, { events: ['order.created', 'payment.received'] });
  const orderId = randomUUID(), eventId = randomUUID();
  const ev = { eventId, tenantId: t.tenantId, type: 'order.created', payload: { orderId, orderNo: 'ORD-00001', total: '118.00' } };
  await bus.publish('inventory', [ev]);
  await bus.publish('inventory', [ev]);                                                                  // the app's outbox retried
  await bus.publish('inventory', [{ eventId: randomUUID(), tenantId: t.tenantId, type: 'stock.adjusted', payload: {} }]);   // not a public event
  await bus.publish('core', [{ eventId: randomUUID(), tenantId: t.tenantId, type: 'payment.received', payload: {} }]);       // core's own: the worker fans those out
  const rows = await rowsOf(ep.id);
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0].event_type, rows[0].payload.data.entity_id, rows[0].payload.data.orderNo], ['order.created', orderId, 'ORD-00001']);
  const other = await newTenant('wh-app2');
  const ep2 = await mkEndpoint(other, { events: ['*'] });
  assert.equal((await rowsOf(ep2.id)).length, 0);                                                        // another workspace never sees it
});
