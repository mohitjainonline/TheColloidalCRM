// N15: the setup checklist. Steps come from real data (counts, connections, the apps' yes/no), only the person's own
// "closed / opened" is stored; staff get a short "where your work is" card; no business data in the answer.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { coreWithInventory, inventoryTestsEnabled, type CoreWithInventory } from '../../test-support/core-with-inventory.js';
import { hashPassword } from '../identity/password.js';

const skip = inventoryTestsEnabled ? false : 'no database configured';
const run = Date.now().toString(36);
const PW = 'correct-horse-battery';
let h: CoreWithInventory; let app: FastifyInstance;
before(async () => { if (!inventoryTestsEnabled) return; h = await coreWithInventory(); app = h.core; });
after(async () => { if (h) await h.close(); });

const call = (method: 'GET' | 'POST', url: string, tok: string, payload?: unknown) =>
  app.inject({ method, url, payload: payload as object, headers: { authorization: `Bearer ${tok}` } });
type Step = { key: string; done: boolean; href: string; title: string; hi: string };
const byKey = (steps: Step[]) => Object.fromEntries(steps.map((s) => [s.key, s]));

test('ONBOARDING: the owner\'s checklist follows real data; closing / reopening is the person\'s own; staff get a short card', { skip }, async () => {
  const r = await app.inject({ method: 'POST', url: '/v1/auth/signup', payload: { email: `onb-${run}@t.example`, password: PW, fullName: 'Owner', businessName: `Onb Co ${run}` } });
  assert.equal(r.statusCode, 201, r.body);
  const t = r.json() as { accessToken: string; tenantId: string };

  let o = (await call('GET', '/v1/onboarding', t.accessToken)).json();
  assert.equal(o.mode, 'setup');
  assert.equal(o.dismissed, false);
  let s = byKey(o.steps);
  for (const k of ['details', 'apps', 'product', 'customer', 'upi', 'team', 'ai']) assert.ok(s[k], `step ${k}`);
  assert.equal(s.apps!.done, true);   // the test server adds every app
  for (const k of ['details', 'product', 'customer', 'upi', 'team', 'ai']) assert.equal(s[k]!.done, false, k);
  assert.equal(o.total, o.steps.length);
  assert.ok(o.steps.every((x: Step) => x.href.startsWith('/app/') && x.title && x.hi));

  // do the work, the steps follow
  assert.equal((await call('POST', '/v1/products', t.accessToken, { sku: 'ONB-1', name: 'Paint 1L', basePrice: 100, taxRate: 18 })).statusCode, 201);
  assert.equal((await call('POST', '/v1/customers', t.accessToken, { businessName: 'Sharma Traders' })).statusCode, 201);
  assert.equal((await app.inject({ method: 'PATCH', url: '/v1/business-profile', payload: { legalName: 'Onb Co Pvt Ltd', stateCode: '27' }, headers: { authorization: `Bearer ${t.accessToken}` } })).statusCode, 200);
  const upi = await call('POST', '/v1/apps/payments/upi/accounts', t.accessToken, { merchantName: 'Onb Co', upiId: 'onbco@okaxis' });
  assert.equal(upi.statusCode, 201, upi.body);
  assert.equal((await call('POST', '/v1/connections', t.accessToken, { kind: 'ai', provider: 'gemini', secrets: { apiKey: `AIza${randomUUID()}` }, config: { model: 'gemini-flash-latest' } })).statusCode, 201);
  const email = `onb-staff-${run}@t.example`;
  const u = (await h.admin.query('INSERT INTO users (email, password_hash, full_name, account_type, subscriber_id) VALUES ($1,$2,$3,$4,(SELECT owner_user_id FROM tenants WHERE id=$5)) RETURNING id', [email, await hashPassword(PW), 'Staff', 'member', t.tenantId])).rows[0];
  await h.admin.query(`INSERT INTO memberships (tenant_id, user_id, role_id, status, joined_at) VALUES ($1,$2,(SELECT id FROM roles WHERE tenant_id=$1 AND name='salesperson'),'active',now())`, [t.tenantId, u.id]);

  o = (await call('GET', '/v1/onboarding', t.accessToken)).json();
  s = byKey(o.steps);
  for (const k of ['details', 'product', 'customer', 'upi', 'team', 'ai']) assert.equal(s[k]!.done, true, k);
  assert.equal(o.done, o.steps.filter((x: Step) => x.done).length);
  // no business data in the answer: only steps
  assert.ok(!JSON.stringify(o).includes('Sharma') && !JSON.stringify(o).includes('onbco@okaxis'));

  // "Later" closes the card for this person only; the Help menu opens it again
  assert.equal((await call('POST', '/v1/onboarding', t.accessToken, { dismissed: true })).statusCode, 200);
  assert.equal((await call('GET', '/v1/onboarding', t.accessToken)).json().dismissed, true);

  // staff: a short "where your work is" card, nothing to tick, not affected by the owner closing theirs
  const staff = (await app.inject({ method: 'POST', url: '/v1/auth/login', payload: { identifier: email, password: PW } })).json().accessToken as string;
  const so = (await call('GET', '/v1/onboarding', staff)).json();
  assert.deepEqual([so.mode, so.total, so.dismissed], ['staff', 0, false]);
  const keys = so.steps.map((x: Step) => x.key);
  assert.ok(keys.includes('my_customers') && keys.includes('my_orders'), keys.join(','));
  assert.ok(!keys.includes('details') && !keys.includes('team'));

  assert.equal((await call('POST', '/v1/onboarding', t.accessToken, { dismissed: false })).statusCode, 200);
  assert.equal((await call('GET', '/v1/onboarding', t.accessToken)).json().dismissed, false);
  assert.equal((await call('POST', '/v1/onboarding', t.accessToken, { dismissed: 'yes' })).statusCode, 400);
});
