// Integration tests (P19): the Webhooks app ("Connect other tools") with core and the other real apps: endpoints, fan-out
// from core's event bus, signed delivery with retries, auto-disable, tenant isolation, the integrations catalogue.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { Pool } from '@crm/db';
import type { FastifyInstance } from 'fastify';
import { coreWithInventory, inventoryTestsEnabled, type CoreWithInventory } from '../../test-support/core-with-inventory.js';
import { callAppOp } from '../apps-clients/app-op.js';
import { hashPassword } from '../identity/password.js';

const enabled = inventoryTestsEnabled;
const skip = enabled ? false : 'no database configured';
const run = Date.now().toString(36);
const PW = 'correct-horse-battery';

type Send = (url: string, headers: Record<string, string>, body: string, timeoutMs: number) => Promise<{ status: number }>;
/** the sender the Webhooks app uses in this run: each test sets what the receiving server does */
let sendNow: Send = async () => ({ status: 200 });
let MAX_ATTEMPTS = 6;
let h: CoreWithInventory; let app: FastifyInstance; let admin: Pool;
before(async () => {
  if (!enabled) return;
  MAX_ATTEMPTS = (await import(fileURLToPath(new URL('../../../../webhooks/dist/app.js', import.meta.url)))).MAX_ATTEMPTS;
  const lookup = async (host: string) => (host.startsWith('evil') ? ['10.0.0.7'] : ['93.184.216.34']);
  h = await coreWithInventory({ webhooks: { lookup, send: (...a: Parameters<Send>) => sendNow(...a) } });
  app = h.core; admin = h.admin;
});
after(async () => { if (h) await h.close(); });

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
const tenantOf = new Map<string, string>();   // endpoint id -> workspace (the app's store is per workspace)
const mkEndpoint = async (t: Auth, body: object = {}) => {
  const r = await call('POST', '/v1/apps/webhooks/endpoints', t.accessToken, { url: 'https://hooks.example.com/crm', ...body });
  assert.equal(r.statusCode, 201, r.body);
  tenantOf.set(r.json().id, t.tenantId);
  return r.json() as { id: string; secret: string; events: string[] };
};
const q = <T = any>(endpointId: string, sql: string) => h.storeQuery<T>(tenantOf.get(endpointId)!, sql, [endpointId]);
const due = (endpointId: string) => q(endpointId, `UPDATE wh_deliveries SET next_attempt_at = now() - interval '1 second' WHERE endpoint_id=$1 AND status='pending'`);
const rowsOf = (endpointId: string) => q(endpointId, 'SELECT * FROM wh_deliveries WHERE endpoint_id=$1 ORDER BY created_at');
/** an event of the workspace, as core's bus hands it to the app; returns how many deliveries exist for it */
async function emit(t: Auth, type: string, entityId: string | null = randomUUID(), id = randomUUID()) {
  await h.bus.publish('core', [{ eventId: id, tenantId: t.tenantId, type, payload: { entityId, total: '118.00' } }]);
  await h.bus.deliverDue(200);
  return Number((await h.storeQuery<{ n: number }>(t.tenantId, 'SELECT count(*)::int AS n FROM wh_deliveries WHERE event_id=$1', [id]))[0]?.n ?? 0);
}
/** what core's worker does every few seconds: the app sends what is due (for one endpoint here) */
async function deliver(endpointId: string, send: Send) {
  sendNow = send;
  return callAppOp<{ delivered: number; failed: number }>(h.opDeps, 'webhooks', 'deliver', tenantOf.get(endpointId)!, { endpointId });
}

test('ENDPOINTS: URL safety, one-time secret (encrypted at rest), permissions, limits', { skip }, async () => {
  const t = await newTenant('wh1');
  const ep = await mkEndpoint(t, { description: 'Zapier', events: ['order.created', 'payment.received'] });
  assert.match(ep.secret, /^whsec_[0-9a-f]{48}$/);
  assert.ok(!(await call('GET', '/v1/apps/webhooks/endpoints', t.accessToken)).body.includes(ep.secret)); // never shown again
  const sealed = (await q<{ secret_sealed: string }>(ep.id, 'SELECT secret_sealed FROM wh_endpoints WHERE id=$1'))[0]!.secret_sealed;
  assert.ok(sealed.startsWith('v1.') && !sealed.includes(ep.secret) && !Buffer.from(sealed.split('.')[2]!, 'base64').includes(Buffer.from(ep.secret)));   // sealed by core's vault

  for (const url of ['http://hooks.example.com/x', 'https://localhost/x', 'https://127.0.0.1/x', 'https://169.254.169.254/latest/meta-data', 'https://evil.example.com/x', 'https://u:p@hooks.example.com/x', 'nope'])
    assert.equal((await call('POST', '/v1/apps/webhooks/endpoints', t.accessToken, { url })).statusCode, 400, url);
  assert.equal((await call('POST', '/v1/apps/webhooks/endpoints', t.accessToken, { url: 'https://hooks.example.com/x', events: ['not.an.event'] })).statusCode, 400);
  assert.equal((await call('PATCH', `/v1/apps/webhooks/endpoints/${ep.id}`, t.accessToken, { url: 'https://evil.example.com/x' })).statusCode, 400); // also on update

  const sp = await salesperson(t.tenantId, 'sp-wh1');
  assert.equal((await call('GET', '/v1/apps/webhooks/endpoints', sp)).statusCode, 403);
  assert.equal((await call('POST', '/v1/apps/webhooks/endpoints', sp, { url: 'https://hooks.example.com/x' })).statusCode, 403);

  for (let i = 0; i < 9; i++) await mkEndpoint(t);
  assert.equal((await call('POST', '/v1/apps/webhooks/endpoints', t.accessToken, { url: 'https://hooks.example.com/eleven' })).statusCode, 400); // max 10
});

test('FAN-OUT: only active endpoints subscribed to the event get a delivery, once per event; tenants are isolated', { skip }, async () => {
  const t = await newTenant('wh2'); const other = await newTenant('wh2b');
  const all = await mkEndpoint(t); // '*'
  const orders = await mkEndpoint(t, { events: ['order.created'] });
  const paid = await mkEndpoint(t, { events: ['payment.received'] });
  const off = await mkEndpoint(t); await call('PATCH', `/v1/apps/webhooks/endpoints/${off.id}`, t.accessToken, { active: false });
  const theirs = await mkEndpoint(other);

  const evId = randomUUID();
  assert.equal(await emit(t, 'order.created', randomUUID(), evId), 2);
  assert.equal(await emit(t, 'order.created', randomUUID(), evId), 2); // reprocessing the same event adds nothing
  assert.deepEqual([(await rowsOf(all.id)).length, (await rowsOf(orders.id)).length, (await rowsOf(paid.id)).length, (await rowsOf(off.id)).length, (await rowsOf(theirs.id)).length], [1, 1, 0, 0, 0]);
  const env = (await rowsOf(all.id))[0].payload;
  assert.deepEqual([env.id, env.type, env.data.total], [evId, 'order.created', '118.00']);

  // tenant isolation on the management API
  assert.equal((await call('PATCH', `/v1/apps/webhooks/endpoints/${theirs.id}`, t.accessToken, { active: false })).statusCode, 404);
  assert.equal((await call('DELETE', `/v1/apps/webhooks/endpoints/${theirs.id}`, t.accessToken)).statusCode, 404);
  assert.equal((await call('POST', `/v1/apps/webhooks/endpoints/${theirs.id}/test`, t.accessToken)).statusCode, 404);
  assert.equal((await call('GET', `/v1/apps/webhooks/endpoints/${all.id}/deliveries`, other.accessToken)).json().data.length, 0);
});

test('DELIVERY: signed request is delivered; secret rotation; test ping', { skip }, async () => {
  const t = await newTenant('wh3');
  const ep = await mkEndpoint(t);
  await emit(t, 'invoice.created');
  const seen: { url: string; headers: Record<string, string>; body: string }[] = [];
  const send: Send = async (url, headers, body) => { seen.push({ url, headers, body }); return { status: 204 }; };
  assert.deepEqual(await deliver(ep.id, send), { delivered: 1, failed: 0 });
  const s = seen[0]!;
  assert.equal(s.url, 'https://hooks.example.com/crm');
  const m = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(s.headers['x-crm-signature']!)!;
  assert.ok(m, 'signature format');
  assert.equal(m[2], createHmac('sha256', ep.secret).update(`${m[1]}.${s.body}`).digest('hex')); // receiver can verify with the secret it was shown
  assert.ok(Math.abs(Number(m[1]) - Date.now() / 1000) < 60);
  assert.equal(s.headers['x-crm-event'], 'invoice.created');
  assert.equal(JSON.parse(s.body).type, 'invoice.created');
  assert.deepEqual([(await rowsOf(ep.id))[0].status, (await rowsOf(ep.id))[0].response_status], ['delivered', 204]);
  assert.equal((await deliver(ep.id, send)).delivered, 0); // nothing delivered twice

  // test ping through the API
  const ping = await call('POST', `/v1/apps/webhooks/endpoints/${ep.id}/test`, t.accessToken);
  assert.equal(ping.statusCode, 202);
  await deliver(ep.id, send);
  const log = (await call('GET', `/v1/apps/webhooks/endpoints/${ep.id}/deliveries`, t.accessToken)).json().data;
  assert.deepEqual(log.map((x: { event_type: string; status: string }) => [x.event_type, x.status]).sort(), [['invoice.created', 'delivered'], ['ping', 'delivered']]);

  // rotation: new secret is shown once; the old one no longer verifies
  const rot = (await call('POST', `/v1/apps/webhooks/endpoints/${ep.id}/rotate-secret`, t.accessToken)).json();
  assert.notEqual(rot.secret, ep.secret);
  seen.length = 0;
  await emit(t, 'payment.received'); await deliver(ep.id, send);
  const m2 = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(seen[0]!.headers['x-crm-signature']!)!;
  assert.equal(m2[2], createHmac('sha256', rot.secret).update(`${m2[1]}.${seen[0]!.body}`).digest('hex'));
  assert.notEqual(m2[2], createHmac('sha256', ep.secret).update(`${m2[1]}.${seen[0]!.body}`).digest('hex'));
});

test('RETRIES: backoff, give up after the last attempt, safe error text, auto-disable of a dead endpoint', { skip }, async () => {
  const t = await newTenant('wh4');
  const ep = await mkEndpoint(t);
  await emit(t, 'order.created');
  const fail500: Send = async () => ({ status: 500 });
  assert.deepEqual(await deliver(ep.id, fail500), { delivered: 0, failed: 1 });
  let r = (await rowsOf(ep.id))[0];
  assert.deepEqual([r.status, r.attempts, r.error, r.response_status], ['pending', 1, 'HTTP 500', 500]);
  assert.ok(new Date(r.next_attempt_at).getTime() > Date.now() + 30_000); // backed off, not retried immediately
  assert.equal((await deliver(ep.id, fail500)).failed, 0); // not due yet

  for (let i = 2; i <= MAX_ATTEMPTS; i++) { await due(ep.id); await deliver(ep.id, fail500); }
  r = (await rowsOf(ep.id))[0];
  assert.deepEqual([r.status, r.attempts], ['failed', MAX_ATTEMPTS]);
  await due(ep.id); assert.equal((await deliver(ep.id, fail500)).failed, 0); // gave up for good

  // errors never echo what the network layer said (it could contain internal addresses or secrets)
  const e2 = await mkEndpoint(t); await emit(t, 'invoice.created');
  await deliver(e2.id, async () => { throw new Error('connect ECONNREFUSED 10.1.2.3:443 token=sekret'); });
  const r2 = (await rowsOf(e2.id)).find((x) => x.event_type === 'invoice.created')!;
  assert.equal(r2.error, 'connection failed');
  await due(e2.id); await deliver(e2.id, async () => { throw new Error('blocked address'); });
  assert.equal((await rowsOf(e2.id)).find((x) => x.event_type === 'invoice.created')!.error, 'blocked address');

  // a dead endpoint switches itself off after too many consecutive failures; re-enabling resets the counter
  const e3 = await mkEndpoint(t);
  await q(e3.id, 'UPDATE wh_endpoints SET consecutive_failures=29 WHERE id=$1');
  await emit(t, 'payment.received');
  await deliver(e3.id, fail500);
  assert.deepEqual((await q(e3.id, 'SELECT active, consecutive_failures FROM wh_endpoints WHERE id=$1'))[0], { active: false, consecutive_failures: 30 });
  const back = await call('PATCH', `/v1/apps/webhooks/endpoints/${e3.id}`, t.accessToken, { active: true });
  assert.deepEqual([back.json().active, back.json().consecutive_failures], [true, 0]);

  // deleting an endpoint with pending deliveries removes them; a disabled endpoint's pending rows fail without sending
  const e4 = await mkEndpoint(t); await emit(t, 'order.created');
  await call('PATCH', `/v1/apps/webhooks/endpoints/${e4.id}`, t.accessToken, { active: false });
  let sent = 0;
  await due(e4.id); await deliver(e4.id, async () => { sent++; return { status: 200 }; });
  assert.equal((await rowsOf(e4.id))[0].status, 'failed');
  assert.equal(sent, 0);
  assert.equal((await call('DELETE', `/v1/apps/webhooks/endpoints/${e4.id}`, t.accessToken)).statusCode, 204);
  assert.equal((await rowsOf(e4.id)).length, 0);
  assert.equal((await deliver(e4.id, async () => ({ status: 200 }))).delivered, 0);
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

test('APP EVENTS: an order from the Inventory app reaches the workspace webhooks once; non-public events never; other workspaces never', { skip }, async () => {
  const t = await newTenant('wh-app');
  const ep = await mkEndpoint(t, { events: ['order.created', 'payment.received'] });
  const orderId = randomUUID(), eventId = randomUUID();
  const ev = { eventId, tenantId: t.tenantId, type: 'order.created', payload: { orderId, orderNo: 'ORD-00001', total: '118.00' } };
  await h.bus.publish('inventory', [ev]);
  await h.bus.publish('inventory', [ev]);                                                                  // the app's outbox retried
  await h.bus.publish('inventory', [{ eventId: randomUUID(), tenantId: t.tenantId, type: 'stock.adjusted', payload: {} }]);   // not a public event: nobody gets it
  await h.bus.deliverDue(200);
  const rows = await rowsOf(ep.id);
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0].event_type, rows[0].payload.data.entity_id, rows[0].payload.data.orderNo], ['order.created', orderId, 'ORD-00001']);
  const other = await newTenant('wh-app2');
  const ep2 = await mkEndpoint(other, { events: ['*'] });
  assert.equal((await rowsOf(ep2.id)).length, 0);                                                        // another workspace never sees it
});

test('OLD ADDRESSES (P19): core\'s webhook routes answer 410 with the app address', { skip }, async () => {
  const t = await newTenant('wh-gone');
  const r = await call('GET', '/v1/webhooks/endpoints', t.accessToken);
  assert.deepEqual([r.statusCode, r.json().error.code], [410, 'moved_to_webhooks_app']);
  assert.equal((await call('PATCH', `/v1/webhooks/endpoints/${randomUUID()}`, t.accessToken, { active: false })).statusCode, 410);
});
