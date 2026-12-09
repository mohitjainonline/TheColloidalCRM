// Integration test (P28): events from outside that a workspace's app cannot take right now are kept (encrypted) and
// handed over later, in order; other workspaces are not held up; the sender gets 200; bad signatures are still refused;
// after 72 hours the event is given up and the workspace told; an app switched off meanwhile drops its waiting events.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { SecretVault } from '@crm/shared';
import { coreWithInventory, inventoryTestsEnabled, type CoreWithInventory } from '../../test-support/core-with-inventory.js';
import { drain, type InboundDeps } from './buffer.js';

const skip = inventoryTestsEnabled && process.env.META_APP_SECRET ? false : 'needs the test databases and META_APP_SECRET';
const run = Date.now().toString(36);
const APP_SECRET = process.env.META_APP_SECRET ?? 'x';
let h: CoreWithInventory; let app: FastifyInstance; let deps: InboundDeps;
let InvalidSignature: new () => Error;
const testGateway = { razorpay: { parse(raw: string, headers: Record<string, string | undefined>, secrets: Record<string, string>) {
  if (headers['x-test-signature'] !== createHmac('sha256', secrets.webhookSecret ?? '').update(raw).digest('hex')) throw new InvalidSignature();
  const b = JSON.parse(raw);
  return [{ eventId: b.id, type: b.type, providerPaymentId: b.paymentId, amount: b.amount, currency: b.currency, invoiceId: b.invoiceId ?? null }];
} } };
const sender = { sent: [] as string[], async sendText(a: { to: string }) { sender.sent.push(a.to); return { messageId: `wamid.out.${randomUUID()}` }; } };

before(async () => {
  if (skip) return;
  InvalidSignature = (await import(fileURLToPath(new URL('../../../../payments/dist/razorpay.js', import.meta.url)))).InvalidSignature;
  h = await coreWithInventory({ payments: { adapters: testGateway }, whatsapp: { sender } });
  app = h.core;
  deps = { ...h.opDeps, vault: new SecretVault(h.config.MASTER_KEY) };
});
after(async () => { if (h) await h.close(); });

const call = (method: 'GET' | 'POST' | 'DELETE', url: string, tok: string, payload?: unknown) => app.inject({ method, url, payload: payload as object, headers: { authorization: `Bearer ${tok}` } });
const digits = (n: number) => Array.from({ length: n }, () => Math.floor(Math.random() * 10)).join('').replace(/^0/, '7');
async function tenant(name: string) {
  const r = await app.inject({ method: 'POST', url: '/v1/auth/signup', payload: { email: `${name}-${run}@t.example`, password: 'correct-horse-battery', fullName: name, businessName: `${name} Co ${run}` } });
  assert.equal(r.statusCode, 201, r.body);
  return r.json() as { accessToken: string; tenantId: string };
}
const wa = (phoneNumberId: string, from: string, text: string) => {
  const raw = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ id: 'WABA', changes: [{ field: 'messages', value: {
    messaging_product: 'whatsapp', metadata: { display_phone_number: '15550001111', phone_number_id: phoneNumberId },
    contacts: [{ profile: { name: 'T' }, wa_id: from }], messages: [{ from, id: `wamid.in.${randomUUID()}`, timestamp: '1', type: 'text', text: { body: text } }] } }] }] });
  return app.inject({ method: 'POST', url: '/webhooks/whatsapp', payload: raw, headers: { 'content-type': 'application/json', 'x-hub-signature-256': 'sha256=' + createHmac('sha256', APP_SECRET).update(raw).digest('hex') } });
};
const buffered = async (tid: string) => (await h.admin.query<{ status: string; attempts: number; last_error: string | null; has_payload: boolean }>(
  `SELECT status, attempts, last_error, payload_enc IS NOT NULL AS has_payload FROM inbound_buffer WHERE tenant_id=$1 ORDER BY created_at, id`, [tid])).rows;
const due = (tid: string) => h.admin.query(`UPDATE inbound_buffer SET next_attempt_at=now() WHERE tenant_id=$1 AND status='pending'`, [tid]);
async function waSetup(name: string) {
  const t = await tenant(name);
  const phoneNumberId = digits(15);
  assert.equal((await call('POST', '/v1/whatsapp/accounts', t.accessToken, { phoneNumberId, wabaId: digits(12), accessToken: `EAAB-${randomUUID()}` })).statusCode, 201);
  return { t, phoneNumberId, from: '91' + digits(10) };
}
const texts = async (tid: string) => (await h.storeQuery<{ body: string }>(tid, `SELECT body FROM wa_messages WHERE direction='in' ORDER BY created_at, id`)).map((r) => r.body);

test('INBOUND WhatsApp: one workspace down -> its messages wait (encrypted), others go through; handed over in order later', { skip }, async () => {
  const a = await waSetup('ib-a'), b = await waSetup('ib-b');
  h.down('whatsapp', a.t.tenantId);
  const r1 = await wa(a.phoneNumberId, a.from, 'first');
  assert.equal(r1.statusCode, 200, r1.body);                                    // Meta is told "received": it does not retry or give up on us
  assert.deepEqual(r1.json().results, ['buffered']);
  assert.deepEqual((await wa(b.phoneNumberId, b.from, 'b is fine')).json().results.length, 1);
  assert.deepEqual(await texts(b.t.tenantId), ['b is fine']);                   // the other workspace is not held up
  h.up('whatsapp');
  // the app is back, but A's first message still waits: the second goes behind it (order kept)
  assert.deepEqual((await wa(a.phoneNumberId, a.from, 'second')).json().results, ['buffered']);
  const rows = await buffered(a.t.tenantId);
  assert.deepEqual(rows.map((x) => [x.status, x.has_payload]), [['pending', true], ['pending', true]]);
  assert.equal(rows[0]!.last_error, 'app_unavailable');
  const raw = (await h.admin.query<{ payload_enc: Buffer }>(`SELECT payload_enc FROM inbound_buffer WHERE tenant_id=$1 LIMIT 1`, [a.t.tenantId])).rows[0]!.payload_enc;
  assert.ok(!raw.includes(Buffer.from('first')) && !raw.includes(Buffer.from(a.from)), 'payload stored in plaintext');

  // not due yet: nothing happens; due and the app is down again: one try, the queue waits longer
  assert.equal((await drain(deps)).delivered, 0);
  h.down('whatsapp', a.t.tenantId); await due(a.t.tenantId);
  const failed = await drain(deps);
  assert.equal(failed.failed, 1);
  assert.deepEqual((await buffered(a.t.tenantId)).map((x) => x.attempts), [1, 0]);
  assert.ok((await h.admin.query(`SELECT 1 FROM inbound_buffer WHERE tenant_id=$1 AND status='pending' AND next_attempt_at > now() + interval '40 seconds'`, [a.t.tenantId])).rowCount === 2);
  h.up('whatsapp'); await due(a.t.tenantId);
  assert.equal((await drain(deps)).delivered, 2);
  assert.deepEqual(await texts(a.t.tenantId), ['first', 'second']);
  assert.deepEqual((await buffered(a.t.tenantId)).map((x) => [x.status, x.has_payload]), [['done', false], ['done', false]]);   // the payload is gone once handed over
  assert.equal((await wa(a.phoneNumberId, a.from, 'third')).json().results[0] === 'buffered', false);                         // queue empty: straight through again
});

test('INBOUND payments: app down -> 200 and kept; later the invoice is paid once; a bad signature is still refused; app switched off drops', { skip }, async () => {
  const t = await tenant('ib-pay');
  await h.admin.query('UPDATE tenants SET gstin=$2 WHERE id=$1', [t.tenantId, '27ABCDE1234F1Z5']);
  const prod = (await call('POST', '/v1/products', t.accessToken, { sku: `IB-${digits(4)}`, name: 'W', basePrice: 100, taxRate: 18 })).json();
  const cust = (await call('POST', '/v1/customers', t.accessToken, { businessName: 'IB Buyer' })).json();
  const order = (await h.invCall('POST', '/orders', t.tenantId, { customerId: cust.id, lines: [{ productId: prod.id, qty: 2 }] })).json();
  const inv = (await h.invCall('POST', `/orders/${order.id}/invoice`, t.tenantId, {})).json();
  const webhookSecret = `whsec_${randomUUID()}`;
  const conn = (await call('POST', '/v1/connections', t.accessToken, { kind: 'payment', provider: 'razorpay', secrets: { webhookSecret } })).json();
  const send = (body: object, secret = webhookSecret) => { const raw = JSON.stringify(body); return app.inject({ method: 'POST', url: `/webhooks/payments/${conn.id}`, payload: raw,
    headers: { 'content-type': 'application/json', 'x-test-signature': createHmac('sha256', secret).update(raw).digest('hex') } }); };
  const ev = { id: `evt_${randomUUID()}`, type: 'captured', paymentId: `pay_${randomUUID()}`, amount: inv.total, currency: 'INR', invoiceId: inv.id };
  const outstanding = async () => (await h.invCall('GET', `/customers/${cust.id}/outstanding`, t.tenantId)).json().outstanding;

  h.down('payments');
  const r = await send(ev);
  assert.deepEqual([r.statusCode, r.json()], [200, { received: true, buffered: true }]);
  assert.equal((await send(ev)).statusCode, 200);                              // Razorpay retries the same event: kept too, counted once later
  assert.equal(await outstanding(), inv.total);
  h.up('payments');
  // a bad signature, while events wait: kept behind them and dropped when its turn comes (the app answers 401)
  assert.equal((await send({ ...ev, id: `evt_${randomUUID()}`, paymentId: `pay_${randomUUID()}` }, 'wrong-secret')).statusCode, 200);
  await due(t.tenantId);
  const d1 = await drain(deps);
  assert.deepEqual([d1.delivered, d1.dropped], [2, 1]);
  assert.equal(await outstanding(), '0.00');                                   // paid once, not twice
  assert.deepEqual((await buffered(t.tenantId)).map((x) => [x.status, x.last_error]).at(-1), ['dropped', 'invalid_signature']);
  // nothing waiting: a bad signature is refused straight away as before
  assert.equal((await send(ev, 'wrong-secret')).statusCode, 401);

  // 72 hours later: given up, payload removed, the workspace told
  h.down('payments');
  assert.equal((await send({ ...ev, id: `evt_${randomUUID()}` })).statusCode, 200);
  await h.admin.query(`UPDATE inbound_buffer SET expires_at=now() - interval '1 second' WHERE tenant_id=$1 AND status='pending'`, [t.tenantId]);
  assert.equal((await drain(deps)).expired, 1);
  assert.deepEqual((await buffered(t.tenantId)).map((x) => [x.status, x.has_payload]).at(-1), ['expired', false]);
  const n = (await h.admin.query<{ title: string; perm: string }>(`SELECT title, perm FROM notifications WHERE tenant_id=$1 AND kind='core.inbound_lost'`, [t.tenantId])).rows;
  assert.deepEqual(n.map((x) => [x.title, x.perm]), [['1 payment updates could not be processed', 'integration.manage']]);

  // the app switched off while events wait: they are dropped, not delivered later
  assert.equal((await send({ ...ev, id: `evt_${randomUUID()}` })).statusCode, 200);
  h.up('payments');
  await h.admin.query(`UPDATE app_subscriptions SET status='cancelled' WHERE tenant_id=$1 AND app_slug='payments'`, [t.tenantId]).catch(() => {});
  const gateOff = { ...deps, gate: { has: async () => false } as unknown as InboundDeps['gate'] };
  await due(t.tenantId);
  assert.equal((await drain(gateOff)).dropped, 1);
  assert.equal((await buffered(t.tenantId)).filter((x) => x.status === 'pending').length, 0);
});
