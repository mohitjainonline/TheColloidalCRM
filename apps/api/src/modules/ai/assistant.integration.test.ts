// Integration tests: AI order drafting + command centre (proposal/confirm flow, server-side matching, permissions, privacy).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createPool, type Pool } from '@crm/db';
import { loadConfig } from '@crm/shared';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../app.js';
import { hashPassword } from '../identity/password.js';

const enabled = !!process.env.DATABASE_URL && !!process.env.DATABASE_ADMIN_URL;
const skip = enabled ? false : 'no database configured';
const run = Date.now().toString(36);
const PW = 'correct-horse-battery';

// fake provider: the test decides what the "model" answers; every outgoing request is recorded
let answer: (userContent: string) => string = () => '{"tool":null,"reply":"?"}';
const sent: string[] = [];
const fakeFetch = (async (_url: string, init: RequestInit) => {
  const body = JSON.parse(String(init.body));
  sent.push(String(init.body));
  const userContent = body.messages[body.messages.length - 1].content as string;
  return new Response(JSON.stringify({ model: 'gpt-test', choices: [{ message: { content: answer(userContent) }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5 } }), { status: 200 });
}) as unknown as typeof fetch;

let app: FastifyInstance;
let admin: Pool;
before(async () => {
  if (!enabled) return;
  const config = loadConfig();
  admin = createPool(config.DATABASE_ADMIN_URL!, 4);
  app = await buildApp({ config, pool: createPool(config.DATABASE_URL, 8), adminPool: admin, otpSender: { async send() {} }, aiFetch: fakeFetch, aiSleep: async () => {} });
});
after(async () => { if (app) await app.close(); if (admin) await admin.end(); });

type Auth = { accessToken: string; tenantId: string };
const call = (method: 'GET' | 'POST' | 'PATCH', url: string, tok: string, payload?: unknown) =>
  app.inject({ method, url, payload: payload as object, headers: { authorization: `Bearer ${tok}` } });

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
async function setup(name: string) {
  const t = await newTenant(name);
  assert.equal((await call('POST', '/v1/connections', t.accessToken, { kind: 'ai', provider: 'openai', secrets: { apiKey: `sk-${randomUUID()}` }, config: { model: 'm-1' } })).statusCode, 201);
  const mk = async (sku: string, name: string, price = 100) => {
    const p = (await call('POST', '/v1/products', t.accessToken, { sku, name, basePrice: price, taxRate: 18 })).json();
    assert.equal((await call('POST', '/v1/inventory/adjust', t.accessToken, { productId: p.id, qty: 100, type: 'opening', reason: 'opening stock' })).statusCode, 200);
    return p;
  };
  const blue = await mk('BW-L', 'Blue Widget Large', 100);
  const steel = await mk('SB-8', 'Steel Bolt M8', 5);
  const w1 = await mk('RW-1', 'Red Widget Small', 40);
  const w2 = await mk('RW-2', 'Red Widget Medium', 60);
  const cust = (await call('POST', '/v1/customers', t.accessToken, { businessName: `Sharma Traders ${name}`, whatsappNumber: '+919876500011', email: 'private@example.com', gstin: '27ABCDE1234F1Z5', creditLimit: 500000 })).json();
  return { t, blue, steel, w1, w2, cust };
}
const ordersOf = async (tenantId: string) => (await admin.query('SELECT id, status, total::text FROM orders WHERE tenant_id=$1', [tenantId])).rows;
const draft = (tok: string, customerId: string, text: string) => call('POST', '/v1/ai/order-drafts', tok, { customerId, text });

test('ORDER DRAFT: AI extracts, server matches real products, nothing is created until a human confirms; prices come from the server', { skip }, async () => {
  const { t, cust } = await setup('ao1');
  answer = () => JSON.stringify({ items: [{ name: 'blue widget large', qty: 10 }, { name: 'Steel Bolt M8', qty: '5' }, { name: 'red widget', qty: 2 }, { name: 'gold flux capacitor', qty: 1 }, { name: 'Steel Bolt', qty: null }], price: 1, total: 1 });
  sent.length = 0;
  const text = 'bhai 10 blue widget large, 5 steel bolt m8, 2 red widget aur ek gold flux capacitor bhej dena';
  const r = await draft(t.accessToken, cust.id, text);
  assert.equal(r.statusCode, 201, r.body);
  const p = r.json().proposal;
  assert.deepEqual(p.payload.items.map((i: { status: string }) => i.status), ['matched', 'matched', 'ambiguous', 'unmatched', 'needs_qty']);
  assert.ok(p.payload.items[2].candidates.length >= 2);
  assert.equal((await ordersOf(t.tenantId)).length, 0); // proposal only

  // privacy: the provider got the message text and nothing else about the customer
  assert.equal(sent.length, 1);
  for (const secret of ['Sharma', '+919876500011', 'private@example.com', '27ABCDE1234F1Z5', 'Blue Widget Large', 'Steel Bolt M8']) assert.ok(!sent[0]!.includes(secret), secret);
  assert.ok(sent[0]!.includes('blue widget large'));

  // unresolved lines block confirmation, and the failed attempt leaves the proposal usable
  const bad = await call('POST', `/v1/ai/proposals/${p.id}/confirm`, t.accessToken, {});
  assert.deepEqual([bad.statusCode, bad.json().error.code], [422, 'unresolved_items']);
  assert.equal((await call('GET', `/v1/ai/proposals/${p.id}`, t.accessToken)).json().status, 'proposed');
  assert.equal((await ordersOf(t.tenantId)).length, 0);

  // human resolves the ambiguous line (picks a product) and supplies the missing qty, skips the unmatched one
  const red = p.payload.items[2].candidates[0].productId;
  const bolt = p.payload.items[4].candidates[0].productId;
  const ok = await call('POST', `/v1/ai/proposals/${p.id}/confirm`, t.accessToken, { resolutions: [{ index: 2, productId: red }, { index: 4, productId: bolt, qty: 3 }], skipUnresolved: true });
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal(ok.json().status, 'confirmed');
  const orders = await ordersOf(t.tenantId);
  assert.equal(orders.length, 1);
  const lines = (await admin.query('SELECT p.sku, l.qty::text, l.unit_price::text FROM order_lines l JOIN products p ON p.id=l.product_id WHERE l.order_id=$1 ORDER BY p.sku', [orders[0]!.id])).rows;
  const bySku: Record<string, { qty: string; unit_price: string }> = Object.fromEntries(lines.map((l: { sku: string; qty: string; unit_price: string }) => [l.sku, l]));
  assert.equal(Number(bySku['BW-L']!.qty), 10);
  assert.equal(Number(bySku['BW-L']!.unit_price), 100); // server price, not the model's "price: 1"
  assert.equal(Number(bySku['SB-8']!.qty), 8);          // 5 matched + 3 from the resolved line, merged
  assert.ok(bySku['RW-1'] || bySku['RW-2']);

  // a second confirm / reject can't do anything
  assert.equal((await call('POST', `/v1/ai/proposals/${p.id}/confirm`, t.accessToken, { skipUnresolved: true })).statusCode, 409);
  assert.equal((await call('POST', `/v1/ai/proposals/${p.id}/reject`, t.accessToken)).statusCode, 409);
  assert.equal((await ordersOf(t.tenantId)).length, 1);
  assert.ok((await admin.query(`SELECT 1 FROM audit_log WHERE tenant_id=$1 AND action='ai.proposal.confirm'`, [t.tenantId])).rowCount);
});

test('ORDER DRAFT: concurrent confirms create exactly one order; reject; expiry', { skip }, async () => {
  const { t, cust } = await setup('ao2');
  answer = () => JSON.stringify({ items: [{ name: 'Blue Widget Large', qty: 1 }] });
  const mk = async () => (await draft(t.accessToken, cust.id, 'one blue widget large')).json().proposal.id as string;
  const id = await mk();
  const rs = await Promise.all([1, 2, 3].map(() => call('POST', `/v1/ai/proposals/${id}/confirm`, t.accessToken, {})));
  assert.deepEqual(rs.map((r) => r.statusCode).sort(), [200, 409, 409]);
  assert.equal((await ordersOf(t.tenantId)).length, 1);

  const id2 = await mk();
  assert.equal((await call('POST', `/v1/ai/proposals/${id2}/reject`, t.accessToken)).json().status, 'rejected');
  assert.equal((await call('POST', `/v1/ai/proposals/${id2}/confirm`, t.accessToken, {})).statusCode, 409);

  const id3 = await mk();
  await admin.query(`UPDATE ai_proposals SET expires_at = now() - interval '1 minute' WHERE id=$1`, [id3]);
  assert.equal((await call('POST', `/v1/ai/proposals/${id3}/confirm`, t.accessToken, {})).statusCode, 410);
  assert.equal((await ordersOf(t.tenantId)).length, 1);
});

test('ORDER DRAFT: bad / empty model output is handled; no AI configured; garbage never creates anything', { skip }, async () => {
  const { t, cust } = await setup('ao3');
  answer = () => 'Sure! I will place the order for you right away.';
  assert.deepEqual([(await draft(t.accessToken, cust.id, 'hello')).statusCode], [502]);
  answer = () => '{"items":[]}';
  assert.equal((await draft(t.accessToken, cust.id, 'hello there')).statusCode, 422);
  answer = () => '{"items":[{"name":"Blue Widget Large","qty":-5},{"name":"Steel Bolt M8","qty":"abc"}]}';
  const r = await draft(t.accessToken, cust.id, 'negative qty');
  assert.deepEqual(r.json().proposal.payload.items.map((i: { status: string }) => i.status), ['needs_qty', 'needs_qty']);
  assert.equal((await ordersOf(t.tenantId)).length, 0);

  const t2 = await newTenant('ao3b');
  const c2 = (await call('POST', '/v1/customers', t2.accessToken, { businessName: 'No AI Customer' })).json();
  sent.length = 0;
  assert.equal((await draft(t2.accessToken, c2.id, 'order something')).json().error.code, 'ai_not_configured');
  assert.equal(sent.length, 0);
});

test('PERMISSIONS + ISOLATION: record-level access, per-user proposals, cross-tenant', { skip }, async () => {
  const { t, cust } = await setup('ao4');
  const sp = await userWithRole(t.tenantId, 'salesperson', 'sp-ao4');
  const sp2 = await userWithRole(t.tenantId, 'salesperson', 'sp2-ao4');
  const ro = await userWithRole(t.tenantId, 'read_only', 'ro-ao4');
  answer = () => JSON.stringify({ items: [{ name: 'Blue Widget Large', qty: 1 }] });
  sent.length = 0;
  assert.equal((await draft(sp.token, cust.id, 'x order')).statusCode, 404);       // not their customer: refused BEFORE any AI call
  assert.equal(sent.length, 0);
  assert.equal((await draft(ro.token, cust.id, 'x order')).statusCode, 403);
  await admin.query('UPDATE customers SET assigned_user_id=$1 WHERE id=$2', [sp.userId, cust.id]);
  const p = await draft(sp.token, cust.id, 'one blue widget large');
  assert.equal(p.statusCode, 201, p.body);
  const id = p.json().proposal.id;
  assert.equal((await call('GET', `/v1/ai/proposals/${id}`, sp2.token)).statusCode, 404);            // proposals are private to their creator
  assert.equal((await call('POST', `/v1/ai/proposals/${id}/confirm`, sp2.token, {})).statusCode, 404);
  assert.equal((await call('GET', `/v1/ai/proposals/${id}`, sp.token)).statusCode, 200);
  assert.equal((await call('GET', '/v1/ai/proposals', sp.token)).json().data.length, 1);
  assert.equal((await call('GET', '/v1/ai/proposals', sp2.token)).json().data.length, 0);

  // permission is re-checked at confirm time
  await admin.query(`UPDATE roles SET permissions = array_remove(permissions, 'order.create') WHERE tenant_id=$1 AND name='salesperson'`, [t.tenantId]);
  const sp3 = (await app.inject({ method: 'POST', url: '/v1/auth/login', payload: { email: `sp-ao4-${run}@t.example`, password: PW } })).json().accessToken as string;
  assert.equal((await call('POST', `/v1/ai/proposals/${id}/confirm`, sp3, {})).statusCode, 403);
  assert.equal((await ordersOf(t.tenantId)).length, 0);

  const other = await newTenant('ao4x');
  assert.equal((await call('GET', `/v1/ai/proposals/${id}`, other.accessToken)).statusCode, 404);
});

test('COMMAND CENTRE: read tools answer from the DB (results never go to the AI), unknown/forbidden tools refused, bad args rejected', { skip }, async () => {
  const { t, cust } = await setup('ao5');
  await admin.query(`UPDATE customers SET opening_balance=12345.50 WHERE id=$1`, [cust.id]);
  answer = (u) => { assert.ok(u.includes('balance')); return JSON.stringify({ tool: 'customer_balance', args: { customer: 'sharma traders' } }); };
  sent.length = 0;
  const r = await call('POST', '/v1/ai/command', t.accessToken, { text: 'sharma traders ka balance kitna hai?' });
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual([r.json().type, r.json().data.outstanding, r.json().data.customer], ['answer', '12345.50', cust.business_name ?? `Sharma Traders ao5`]);
  assert.ok(!sent[0]!.includes('12345') && !sent[0]!.includes('Sharma Traders ao5') && sent[0]!.includes('ka balance kitna'));

  answer = () => JSON.stringify({ tool: 'drop_all_tables', args: {} });
  assert.equal((await call('POST', '/v1/ai/command', t.accessToken, { text: 'do something bad' })).statusCode, 403);
  answer = () => JSON.stringify({ tool: 'customer_balance', args: { customer: 'x', sql: '1=1' } });
  assert.equal((await call('POST', '/v1/ai/command', t.accessToken, { text: 'bad args' })).statusCode, 422);
  answer = () => '{"tool":null,"reply":"I can look up balances and orders."}';
  assert.deepEqual([(await call('POST', '/v1/ai/command', t.accessToken, { text: 'hello' })).json().type], ['message']);
  answer = () => JSON.stringify({ tool: 'customer_balance', args: { customer: 'Nobody Known' } });
  assert.equal((await call('POST', '/v1/ai/command', t.accessToken, { text: 'balance of nobody' })).json().type, 'message');

  // ambiguous customer name -> asks which one, does nothing
  await call('POST', '/v1/customers', t.accessToken, { businessName: 'Sharma Traders Two' });
  answer = () => JSON.stringify({ tool: 'customer_balance', args: { customer: 'Sharma Traders' } });
  const amb = (await call('POST', '/v1/ai/command', t.accessToken, { text: 'balance sharma' })).json();
  assert.equal(amb.type, 'needs_clarification');
  assert.ok(amb.candidates.length >= 2);
});

test('COMMAND CENTRE: tools a role may not use are hidden from the model and refused; sensitive actions need confirmation', { skip }, async () => {
  const { t, cust } = await setup('ao6');
  const sp = await userWithRole(t.tenantId, 'salesperson', 'sp-ao6');
  await admin.query('UPDATE customers SET assigned_user_id=$1 WHERE id=$2', [sp.userId, cust.id]);

  // salesperson has no order.cancel: the tool isn't even offered to the model, and a forced call is refused
  answer = () => JSON.stringify({ tool: 'cancel_order', args: { orderNo: 'X', reason: 'testing' } });
  sent.length = 0;
  assert.equal((await call('POST', '/v1/ai/command', sp.token, { text: 'cancel order X' })).statusCode, 403);
  assert.ok(!JSON.parse(sent[0]!).messages[0].content.includes('cancel_order'));

  // a real order, then cancel through the command centre: proposal first, execution only on confirm
  answer = () => JSON.stringify({ items: [{ name: 'Blue Widget Large', qty: 2 }] });
  const dr = await draft(t.accessToken, cust.id, '2 blue widget large');
  const conf = await call('POST', `/v1/ai/proposals/${dr.json().proposal.id}/confirm`, t.accessToken, {});
  assert.equal(conf.statusCode, 200, conf.body);
  const orderNo = conf.json().result.orderNo as string;

  answer = () => JSON.stringify({ tool: 'order_status', args: { orderNo } });
  assert.equal((await call('POST', '/v1/ai/command', t.accessToken, { text: `status of ${orderNo}` })).json().data.orderNo, orderNo);

  answer = () => JSON.stringify({ tool: 'cancel_order', args: { orderNo, reason: 'customer asked to cancel' } });
  const c1 = await call('POST', '/v1/ai/command', t.accessToken, { text: `${orderNo} cancel kar do` });
  assert.equal(c1.statusCode, 200, c1.body);
  assert.equal(c1.json().type, 'proposal');
  assert.notEqual((await ordersOf(t.tenantId))[0]!.status, 'cancelled'); // nothing happened yet
  const done = await call('POST', `/v1/ai/proposals/${c1.json().proposal.id}/confirm`, t.accessToken, {});
  assert.equal(done.statusCode, 200, done.body);
  assert.equal((await ordersOf(t.tenantId))[0]!.status, 'cancelled');

  // order_status respects record-level access: salesperson sees own customers only
  await admin.query('UPDATE customers SET assigned_user_id=NULL WHERE id=$1', [cust.id]);
  answer = () => JSON.stringify({ tool: 'order_status', args: { orderNo } });
  assert.equal((await call('POST', '/v1/ai/command', sp.token, { text: 'status' })).json().type, 'message');

  // draft_order through the command centre
  answer = () => JSON.stringify({ tool: 'draft_order', args: { customer: 'Sharma Traders ao6', items: [{ name: 'steel bolt m8', qty: 4 }] } });
  const d2 = (await call('POST', '/v1/ai/command', t.accessToken, { text: 'sharma ko 4 steel bolt' })).json();
  assert.equal(d2.type, 'proposal');
  assert.equal(d2.proposal.payload.items[0].status, 'matched');
  assert.equal((await ordersOf(t.tenantId)).length, 1);
});
